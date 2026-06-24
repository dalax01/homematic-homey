'use strict';

const Homey = require('homey');
const { colorize, LOG_COLORS } = require('../../lib/utils');

/**
 * A single Homematic IP thermostat (radiator valve or wall thermostat).
 * State is delivered by the shared client's 'state' event (one cloud poll +
 * WebSocket pushes per access point, not per device). Setpoint changes are sent
 * to the device's HEATING group, which is how the cloud models heating control.
 */
module.exports = class ThermostatDevice extends Homey.Device {

  async onInit() {
    const { id, accessPointId } = this.getData();
    this._deviceId = id;
    this._accessPointId = accessPointId;
    this._heatingGroupId = this.getStoreValue('heatingGroupId') || null;

    this.registerCapabilityListener('target_temperature', (value) => this._onSetTargetTemperature(value));

    try {
      this._client = await this.homey.app.getClient(accessPointId);
      this._onState = (state) => {
        this._applyState(state).catch((err) => this.error(colorize(LOG_COLORS.ERROR, `apply state failed: ${err.message}`)));
      };
      this._client.on('state', this._onState);
      if (this._client.latestState) await this._applyState(this._client.latestState);
    } catch (err) {
      this.error(colorize(LOG_COLORS.ERROR, `Init failed: ${err.message}`));
      this.setUnavailable('Unreachable').catch(() => {});
    }

    this.log(colorize(LOG_COLORS.SUCCESS, `Thermostat ${this.getName()} initialized`));
  }

  /** Applies a full getCurrentState payload to this device's capabilities. */
  async _applyState(state) {
    const parsed = ThermostatDevice._parse(state, this._deviceId);
    if (!parsed) {
      this.setUnavailable('Device not found in account').catch(() => {});
      return;
    }

    if (parsed.heatingGroupId && parsed.heatingGroupId !== this._heatingGroupId) {
      this._heatingGroupId = parsed.heatingGroupId;
      this.setStoreValue('heatingGroupId', parsed.heatingGroupId).catch(() => {});
    }

    await this._ensureOptionalCapabilities(parsed);

    if (parsed.unreach) {
      this.setUnavailable('Access point reports device unreachable').catch(() => {});
    } else {
      this.setAvailable().catch(() => {});
    }

    await this._set('measure_temperature', parsed.measureTemperature);
    await this._set('target_temperature', parsed.targetTemperature);
    if (this.hasCapability('measure_humidity')) {
      await this._set('measure_humidity', parsed.humidity);
    }
    if (this.hasCapability('alarm_battery')) {
      await this._set('alarm_battery', parsed.lowBattery);
    }
  }

  /**
   * Adds/removes optional capabilities to match what the device reports:
   * `measure_humidity` only when humidity is present, and `alarm_battery` only
   * for battery-powered models (mains wall thermostats report none).
   */
  async _ensureOptionalCapabilities(parsed) {
    const hasHumidity = parsed.humidity !== null && parsed.humidity !== undefined;
    if (hasHumidity && !this.hasCapability('measure_humidity')) {
      await this.addCapability('measure_humidity').catch(() => {});
    }
    if (!hasHumidity && this.hasCapability('measure_humidity')) {
      await this.removeCapability('measure_humidity').catch(() => {});
    }

    if (parsed.hasBattery && !this.hasCapability('alarm_battery')) {
      await this.addCapability('alarm_battery').catch(() => {});
      await this.setEnergy({ batteries: ['AA', 'AA'] }).catch(() => {});
    }
    if (!parsed.hasBattery && this.hasCapability('alarm_battery')) {
      await this.removeCapability('alarm_battery').catch(() => {});
    }
  }

  async _set(capability, value) {
    if (value === undefined || value === null) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch((err) => {
      this.error(colorize(LOG_COLORS.ERROR, `Failed to set ${capability}: ${err.message}`));
    });
  }

  /** Sends a new target temperature to the device's heating group. */
  async _onSetTargetTemperature(value) {
    if (!this._heatingGroupId && this._client && this._client.latestState) {
      const parsed = ThermostatDevice._parse(this._client.latestState, this._deviceId);
      if (parsed && parsed.heatingGroupId) this._heatingGroupId = parsed.heatingGroupId;
    }
    if (!this._heatingGroupId) {
      throw new Error('No heating group found for this thermostat.');
    }
    this.log(colorize(LOG_COLORS.COMMAND, `Set target temperature -> ${value}°C (group ${this._heatingGroupId})`));
    await this._client.setGroupSetPointTemperature(this._heatingGroupId, value);
    // Don't force a refresh here: the actuator (e.g. FSM16) switches on a few
    // seconds later, and its WebSocket push drives the update. Refreshing now
    // would fetch stale power and consume the throttle window, delaying the
    // real update. The new setpoint already shows via Homey's optimistic UI.
  }

  /**
   * Extracts thermostat values from a getCurrentState payload.
   * @returns {null | {
   *   measureTemperature: number|null,
   *   targetTemperature: number|null,
   *   humidity: number|null,
   *   hasBattery: boolean,
   *   lowBattery: boolean,
   *   unreach: boolean,
   *   heatingGroupId: string|null,
   * }}
   */
  static _parse(state, deviceId) {
    const device = state && state.devices && state.devices[deviceId];
    if (!device) return null;

    const channels = Object.values(device.functionalChannels || {});
    const base = channels.find((c) => c.functionalChannelType === 'DEVICE_BASE') || channels[0] || {};
    // The heating channel is whichever one carries a setpoint.
    const climate = channels.find((c) => typeof c.setPointTemperature === 'number') || {};

    let heatingGroupId = null;
    for (const gid of climate.groups || []) {
      const group = state.groups && state.groups[gid];
      if (group && group.type === 'HEATING') {
        heatingGroupId = gid; break;
      }
    }

    let measureTemperature = null;
    if (typeof climate.actualTemperature === 'number') {
      measureTemperature = climate.actualTemperature;
    } else if (typeof climate.valveActualTemperature === 'number') {
      measureTemperature = climate.valveActualTemperature;
    }

    return {
      measureTemperature,
      targetTemperature: typeof climate.setPointTemperature === 'number' ? climate.setPointTemperature : null,
      humidity: typeof climate.humidity === 'number' ? climate.humidity : null,
      hasBattery: typeof base.lowBat === 'boolean',
      lowBattery: base.lowBat === true,
      unreach: base.unreach === true,
      heatingGroupId,
    };
  }

  _teardown() {
    if (this._client && this._onState) {
      this._client.removeListener('state', this._onState);
    }
  }

  onDeleted() {
    this._teardown();
    this.log(colorize(LOG_COLORS.INFO, `Thermostat ${this.getName()} deleted`));
  }

  onUninit() {
    this._teardown();
  }

};
