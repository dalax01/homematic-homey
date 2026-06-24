'use strict';

const Homey = require('homey');
const HomematicIPClient = require('../../lib/homematicip');
const { colorize, LOG_COLORS } = require('../../lib/utils');

/**
 * Decides whether a device is a thermostat by structure rather than by a
 * hard-coded type list: a thermostat owns a channel carrying a numeric
 * `setPointTemperature` that belongs to a HEATING group. This catches radiator
 * valves (HmIP-eTRV) and wall thermostats (HmIP-WTH, HmIP-BWTH, …) alike, and
 * correctly ignores switch actuators (HmIP-FSM16) that share the heating group
 * but have no setpoint of their own.
 */
function isThermostat(device, state) {
  const channels = Object.values(device.functionalChannels || {});
  return channels.some((channel) => {
    if (typeof channel.setPointTemperature !== 'number') return false;
    return (channel.groups || []).some((gid) => {
      const group = state.groups && state.groups[gid];
      return group && group.type === 'HEATING';
    });
  });
}

/**
 * Thermostat driver. Pairing is a two-stage custom flow:
 *   - "start" view registers the Cloud Access Point (button press handshake),
 *   - "list_devices" enumerates thermostats from the cloud state.
 */
module.exports = class ThermostatDriver extends Homey.Driver {

  async onInit() {
    this.log(colorize(LOG_COLORS.INFO, 'ThermostatDriver initialized'));
  }

  onPair(session) {
    // Access point id chosen during this pairing session, used by list_devices.
    let accessPointId = null;

    /**
     * The login_credentials template calls this with the SGTIN (as username)
     * and optional PIN (as password). On a first-time SGTIN it runs the full
     * registration handshake — the user must press the blue button on the
     * access point within ~60s while this polls. An already-registered SGTIN
     * is reused immediately (no button press). Returns true to advance.
     */
    session.setHandler('login', async ({ username, password }) => {
      const sgtin = (username || '').trim();
      const pin = (password || '').trim() || null;

      const normalized = HomematicIPClient.normalizeSgtin(sgtin);
      if (normalized.length < 8) {
        throw new Error('Please enter a valid Access Point SGTIN.');
      }

      // Already registered? Reuse it — getClient performs an initial state
      // fetch, so a populated latestState confirms the token still works.
      // Otherwise fall through to a fresh registration (which blinks the LED).
      if (this.homey.app.getStoredAccessPoint(normalized)) {
        const existingClient = await this.homey.app.getClient(normalized).catch(() => null);
        if (existingClient && existingClient.latestState) {
          accessPointId = normalized;
          this.log(colorize(LOG_COLORS.SUCCESS, `[pair] Access point ${normalized} already registered; reusing.`));
          return true;
        }
        this.log(colorize(LOG_COLORS.WARNING, '[pair] Stored registration unusable; re-registering...'));
      }

      const client = new HomematicIPClient({
        accessPointId: sgtin,
        pin,
        log: (msg) => this.log(colorize(LOG_COLORS.SYSTEM, `[pair] ${msg}`)),
        error: (msg) => this.error(colorize(LOG_COLORS.ERROR, `[pair] ${msg}`)),
      });

      await client.lookupHosts();
      const result = await client.register({
        deviceName: 'Homey (Homematic IP app)',
        timeoutMs: 60000,
        onWaiting: () => this.log(colorize(LOG_COLORS.INFO, '[pair] Waiting for the blue button to be pressed on the access point...')),
      });

      this.homey.app.saveAccessPoint({
        accessPointId: client.accessPointId,
        authToken: result.authToken,
        clientId: result.clientId,
        deviceId: result.deviceId,
        pin,
      });

      accessPointId = client.accessPointId;
      this.log(colorize(LOG_COLORS.SUCCESS, `[pair] Registered access point ${accessPointId}`));
      return true;
    });

    /** Enumerate thermostats: the just-registered access point, else all stored ones. */
    session.setHandler('list_devices', async () => {
      const ids = accessPointId ? [accessPointId] : this.homey.app.getAccessPointIds();
      if (ids.length === 0) {
        throw new Error('No access point registered yet. Enter your SGTIN and press the blue button first.');
      }

      const devices = [];
      for (const apId of ids) {
        // eslint-disable-next-line no-await-in-loop
        const client = await this.homey.app.getClient(apId);
        // getClient already performed an initial fetch; reuse it.
        // eslint-disable-next-line no-await-in-loop
        const state = client.latestState || await client.getCurrentState();
        for (const device of Object.values(state.devices || {})) {
          if (!isThermostat(device, state)) continue;
          devices.push({
            name: device.label || device.type,
            data: { id: device.id, accessPointId: apId },
          });
        }
      }

      this.log(colorize(LOG_COLORS.INFO, `[pair] Found ${devices.length} thermostat(s)`));
      return devices;
    });
  }

};
