'use strict';

const Homey = require('homey');
const HomematicIPClient = require('../../lib/homematicip');
const { colorize, LOG_COLORS } = require('../../lib/utils');

/**
 * Returns the first switch-measuring channel on a device, or null. These are
 * actuators that report both an on/off state and live power consumption
 * (HmIP-FSM16, metered plugs, …). The HmIP-FSM16 driving an infrared panel is
 * detected here; thermostats (no power measurement) are excluded.
 */
function meteredSwitchChannel(device) {
  const channels = Object.values(device.functionalChannels || {});
  return channels.find((c) => typeof c.on === 'boolean' && typeof c.currentPowerConsumption === 'number') || null;
}

/**
 * Driver for metered switch actuators (read-only monitoring). Pairing reuses an
 * already-registered access point when one exists; otherwise it runs the same
 * button-press registration as the thermostat driver.
 */
module.exports = class SwitchDriver extends Homey.Driver {

  async onInit() {
    this.log(colorize(LOG_COLORS.INFO, 'SwitchDriver initialized'));
  }

  onPair(session) {
    let chosenAccessPointId = null;

    /**
     * login_credentials handler: SGTIN as username, optional PIN as password.
     * Reuses an already-registered access point (the common case, since you
     * likely registered while pairing a thermostat); otherwise runs the
     * button-press registration.
     */
    session.setHandler('login', async ({ username, password }) => {
      const sgtin = (username || '').trim();
      const pin = (password || '').trim() || null;

      const normalized = HomematicIPClient.normalizeSgtin(sgtin);
      if (normalized.length < 8) {
        throw new Error('Please enter a valid Access Point SGTIN.');
      }

      if (this.homey.app.getStoredAccessPoint(normalized)) {
        const existingClient = await this.homey.app.getClient(normalized).catch(() => null);
        if (existingClient && existingClient.latestState) {
          chosenAccessPointId = normalized;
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
      const result = await client.register({ deviceName: 'Homey (Homematic IP app)', timeoutMs: 60000 });
      this.homey.app.saveAccessPoint({
        accessPointId: client.accessPointId,
        authToken: result.authToken,
        clientId: result.clientId,
        deviceId: result.deviceId,
        pin,
      });
      chosenAccessPointId = client.accessPointId;
      return true;
    });

    session.setHandler('list_devices', async () => {
      const ids = chosenAccessPointId ? [chosenAccessPointId] : this.homey.app.getAccessPointIds();
      if (ids.length === 0) {
        throw new Error('No access point registered yet.');
      }

      const devices = [];
      for (const accessPointId of ids) {
        // eslint-disable-next-line no-await-in-loop
        const client = await this.homey.app.getClient(accessPointId);
        // getClient already performed an initial fetch; reuse it.
        // eslint-disable-next-line no-await-in-loop
        const state = client.latestState || await client.getCurrentState();
        for (const device of Object.values(state.devices || {})) {
          if (!meteredSwitchChannel(device)) continue;
          devices.push({
            name: device.label || device.type,
            data: { id: device.id, accessPointId },
          });
        }
      }

      this.log(colorize(LOG_COLORS.INFO, `[pair] Found ${devices.length} metered switch(es)`));
      return devices;
    });
  }

};
