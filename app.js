'use strict';

const Homey = require('homey');
const HomematicIPClient = require('./lib/homematicip');
const { colorize, LOG_COLORS } = require('./lib/utils');

const SETTINGS_KEY = 'accessPoints';

/**
 * Main app class. Owns one shared HomematicIPClient per registered Cloud Access
 * Point, persists registration tokens in app settings, and brokers access for
 * the device instances.
 */
class HomematicApp extends Homey.App {

  async onInit() {
    this.log(colorize(LOG_COLORS.INFO, 'Initializing Homematic IP app...'));

    // Surface otherwise-silent crashes: an unhandled rejection or thrown error
    // during pairing kills the app process, which shows up as a blank page.
    process.on('unhandledRejection', (reason) => {
      this.error(colorize(LOG_COLORS.ERROR, '[unhandledRejection]'), reason && reason.stack ? reason.stack : reason);
    });
    process.on('uncaughtException', (err) => {
      this.error(colorize(LOG_COLORS.ERROR, '[uncaughtException]'), err && err.stack ? err.stack : err);
    });

    /** @type {Map<string, HomematicIPClient>} accessPointId -> client */
    this._clients = new Map();

    await this._restoreClients();

    this.log(colorize(LOG_COLORS.SUCCESS, 'Homematic IP app initialized'));
  }

  /** Reads stored access points and connects a client for each. */
  async _restoreClients() {
    const accessPoints = this.homey.settings.get(SETTINGS_KEY) || {};
    const ids = Object.keys(accessPoints);
    if (ids.length === 0) {
      this.log(colorize(LOG_COLORS.WARNING, 'No access points registered yet; pair a device to begin.'));
      return;
    }
    for (const id of ids) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.getClient(id);
        this.log(colorize(LOG_COLORS.SUCCESS, `Restored access point ${id}`));
      } catch (err) {
        this.error(colorize(LOG_COLORS.ERROR, `Failed to restore access point ${id}:`), err.message);
      }
    }
  }

  /** Persisted registration record for an access point, or null. */
  getStoredAccessPoint(accessPointId) {
    const accessPoints = this.homey.settings.get(SETTINGS_KEY) || {};
    return accessPoints[HomematicIPClient.normalizeSgtin(accessPointId)] || null;
  }

  /** Ids of all currently registered access points. */
  getAccessPointIds() {
    return Object.keys(this.homey.settings.get(SETTINGS_KEY) || {});
  }

  /** Saves (or updates) an access point's registration and clears any cached client. */
  saveAccessPoint(record) {
    const id = HomematicIPClient.normalizeSgtin(record.accessPointId);
    const accessPoints = this.homey.settings.get(SETTINGS_KEY) || {};
    accessPoints[id] = {
      accessPointId: id,
      authToken: record.authToken,
      clientId: record.clientId,
      deviceId: record.deviceId,
      pin: record.pin || null,
    };
    this.homey.settings.set(SETTINGS_KEY, accessPoints);
    // Drop any stale client so the next getClient() rebuilds with fresh tokens.
    const existing = this._clients.get(id);
    if (existing) {
      existing.disconnect();
      this._clients.delete(id);
    }
  }

  /**
   * Returns a connected, shared client for the access point, creating and
   * connecting it on first use. Devices on the same access point share one
   * client (one WebSocket, one state poll).
   * @returns {Promise<HomematicIPClient>}
   */
  async getClient(accessPointId) {
    const id = HomematicIPClient.normalizeSgtin(accessPointId);
    if (this._clients.has(id)) return this._clients.get(id);

    const stored = this.getStoredAccessPoint(id);
    if (!stored) {
      throw new Error(`Access point ${id} is not registered. Re-pair the device.`);
    }

    const client = new HomematicIPClient({
      accessPointId: id,
      authToken: stored.authToken,
      clientId: stored.clientId,
      deviceId: stored.deviceId,
      pin: stored.pin,
      log: (msg) => this.log(colorize(LOG_COLORS.SYSTEM, `[${id}] ${msg}`)),
      error: (msg) => this.error(colorize(LOG_COLORS.ERROR, `[${id}] ${msg}`)),
    });

    // Always have an 'error' listener so a WebSocket error can never crash the app.
    client.on('error', (err) => this.error(colorize(LOG_COLORS.ERROR, `[${id}] client error: ${err && err.message}`)));

    await client.lookupHosts();
    await client.connectWebSocket();
    // One initial state fetch shared by all devices, then a slow safety-net poll.
    // Realtime changes arrive over the WebSocket; the poll is just a backstop.
    await client.refreshNow().catch((err) => this.error(colorize(LOG_COLORS.ERROR, `[${id}] initial state failed: ${err.message}`)));
    client.startPolling();
    this._clients.set(id, client);
    return client;
  }

  async onUninit() {
    this.log(colorize(LOG_COLORS.INFO, 'Shutting down Homematic IP app...'));
    for (const client of this._clients.values()) {
      try {
        client.disconnect();
      } catch (_) { /* ignore */ }
    }
    this._clients.clear();
  }

}

module.exports = HomematicApp;
