'use strict';

const Homey = require('homey');
const { colorize, LOG_COLORS } = require('../../lib/utils');

/**
 * A metered switch actuator (HmIP-FSM16 driving an infrared panel), exposed
 * read-only: whether the panel is currently heating (onoff), its live power
 * (measure_power) and cumulative energy (meter_power). State arrives via the
 * shared client's 'state' event; switching is left to the Homematic heating
 * group, so onoff is not settable.
 */
module.exports = class SwitchDevice extends Homey.Device {

  async onInit() {
    const { id, accessPointId } = this.getData();
    this._deviceId = id;
    this._accessPointId = accessPointId;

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

    this.log(colorize(LOG_COLORS.SUCCESS, `Switch ${this.getName()} initialized`));
  }

  async _applyState(state) {
    const parsed = SwitchDevice._parse(state, this._deviceId);
    if (!parsed) {
      this.setUnavailable('Device not found in account').catch(() => {});
      return;
    }

    if (parsed.unreach) {
      this.setUnavailable('Access point reports device unreachable').catch(() => {});
    } else {
      this.setAvailable().catch(() => {});
    }

    await this._set('onoff', parsed.on);
    await this._set('measure_power', parsed.power);
    if (this.hasCapability('meter_power')) {
      await this._set('meter_power', parsed.energy);
    }
  }

  async _set(capability, value) {
    if (value === undefined || value === null) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch((err) => {
      this.error(colorize(LOG_COLORS.ERROR, `Failed to set ${capability}: ${err.message}`));
    });
  }

  /**
   * @returns {null | { on: boolean, power: number|null, energy: number|null, unreach: boolean }}
   */
  static _parse(state, deviceId) {
    const device = state && state.devices && state.devices[deviceId];
    if (!device) return null;

    const channels = Object.values(device.functionalChannels || {});
    const base = channels.find((c) => c.functionalChannelType === 'DEVICE_BASE') || channels[0] || {};
    const sw = channels.find((c) => typeof c.on === 'boolean' && typeof c.currentPowerConsumption === 'number') || {};

    return {
      on: sw.on === true,
      power: typeof sw.currentPowerConsumption === 'number' ? sw.currentPowerConsumption : null,
      energy: typeof sw.energyCounter === 'number' ? sw.energyCounter : null,
      unreach: base.unreach === true,
    };
  }

  _teardown() {
    if (this._client && this._onState) {
      this._client.removeListener('state', this._onState);
    }
  }

  onDeleted() {
    this._teardown();
    this.log(colorize(LOG_COLORS.INFO, `Switch ${this.getName()} deleted`));
  }

  onUninit() {
    this._teardown();
  }

};
