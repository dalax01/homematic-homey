'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const fetch = require('node-fetch');
const WebSocket = require('ws');
const { HomematicRegistrationError, HomematicApiError } = require('./exceptions');

/**
 * Client for the Homematic IP cloud (the same backend the official Homematic IP
 * smartphone app talks to). There is no official public API, so this implements
 * the well-known, reverse-engineered protocol used by the `homematicip` project.
 *
 * Lifecycle:
 *   1. Registration (one-time, during pairing): the user enters their Cloud
 *      Access Point SGTIN, we request a connection, the user presses the blue
 *      button on the access point, and we exchange that for a long-lived
 *      authToken + clientId. Those are stored by the app.
 *   2. Operation: with a stored authToken we look up the account's REST and
 *      WebSocket hosts, pull full state via getCurrentState, send control
 *      commands, and receive push events over the WebSocket.
 */
class HomematicIPClient extends EventEmitter {

  /** Endpoint that resolves which cloud host serves a given access point. */
  static LOOKUP_URL = 'https://lookup.homematic.com:48335/getHost';

  /** Salt baked into the official clients; combined with the SGTIN to derive CLIENTAUTH. */
  static AUTH_TOKEN_SALT = 'jiLpVitHvWnIGD1yo7MA';

  /**
   * @param {object} opts
   * @param {string} opts.accessPointId - SGTIN, normalized (upper-case, no dashes).
   * @param {string} [opts.authToken]   - long-lived token from registration.
   * @param {string} [opts.clientId]    - client id from registration.
   * @param {string} [opts.pin]         - optional system PIN of the access point.
   * @param {string} [opts.deviceId]    - our client UUID (stable per install).
   * @param {(msg: string) => void} [opts.log]
   * @param {(msg: string) => void} [opts.error]
   */
  constructor({
    accessPointId, authToken, clientId, pin, deviceId, log, error,
  } = {}) {
    super();
    this.setMaxListeners(50); // all devices on this access point subscribe to 'state'
    this.accessPointId = HomematicIPClient.normalizeSgtin(accessPointId);
    this.authToken = authToken || null;
    this.clientId = clientId || null;
    this.pin = pin || null;
    this.deviceId = deviceId || crypto.randomUUID();
    this.clientAuthToken = HomematicIPClient.computeClientAuthToken(this.accessPointId);

    this.urlREST = null;
    this.urlWebSocket = null;
    this._ws = null;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._everConnected = false;
    this._closing = false;

    // Shared state: a single getCurrentState is fetched per access point and
    // broadcast to all devices via the 'state' event, instead of every device
    // polling the cloud independently (which the cloud rate-limits).
    this.latestState = null;
    this._refreshTimer = null;
    this._emitTimer = null;
    this._pollTimer = null;
    this._pingTimer = null;
    this._lastRefresh = 0;
    this._rateLimitedUntil = 0;

    this.log = log || (() => {});
    this.error = error || (() => {});
  }

  /** Strips separators and upper-cases an SGTIN so it matches the cloud's id format. */
  static normalizeSgtin(sgtin) {
    return String(sgtin || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  }

  /** CLIENTAUTH header value = SHA512(SGTIN + salt), upper-case hex. */
  static computeClientAuthToken(accessPointId) {
    const normalized = HomematicIPClient.normalizeSgtin(accessPointId);
    return crypto
      .createHash('sha512')
      .update(normalized + HomematicIPClient.AUTH_TOKEN_SALT)
      .digest('hex')
      .toUpperCase();
  }

  /** Characteristics block the cloud expects on lookup/state calls. */
  get clientCharacteristics() {
    return {
      apiVersion: '12',
      applicationIdentifier: 'homey',
      applicationVersion: '1.0',
      deviceManufacturer: 'Athom',
      deviceType: 'Computer',
      language: 'en_US',
      osType: 'Linux',
      osVersion: 'Homey',
    };
  }

  /** Headers for unauthenticated (registration) calls. */
  _baseHeaders() {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      VERSION: '12',
      CLIENTAUTH: this.clientAuthToken,
    };
    if (this.pin) headers.PIN = this.pin;
    return headers;
  }

  /** Headers for authenticated calls (adds AUTHTOKEN). */
  _authHeaders() {
    return Object.assign(this._baseHeaders(), { AUTHTOKEN: this.authToken });
  }

  /**
   * Resolves and caches the REST + WebSocket hosts for this access point.
   * Must be called before any REST/WS operation.
   */
  async lookupHosts() {
    const res = await fetch(HomematicIPClient.LOOKUP_URL, {
      method: 'POST',
      headers: this._baseHeaders(),
      body: JSON.stringify({
        id: this.accessPointId,
        clientCharacteristics: this.clientCharacteristics,
      }),
    });
    if (!res.ok) {
      throw new HomematicApiError(`Host lookup failed (HTTP ${res.status}). Check the access point SGTIN.`, res.status);
    }
    const data = await res.json();
    this.urlREST = data.urlREST;
    this.urlWebSocket = data.urlWebSocket;
    this.log(`Resolved hosts: REST=${this.urlREST} WS=${this.urlWebSocket}`);
    return data;
  }

  /** POST helper against the resolved REST host. Returns the raw response. */
  async _post(path, body, { auth = true } = {}) {
    // During a 429 cooldown, fail fast locally instead of hitting the cloud —
    // every request while limited only extends the block. (Background refreshes
    // are already scheduled for after the cooldown; this guards control commands
    // a user might fire during the window.)
    if (Date.now() < this._rateLimitedUntil) {
      throw new HomematicApiError('Rate limited by the Homematic cloud — wait a moment before retrying.', 429);
    }
    if (!this.urlREST) await this.lookupHosts();
    const res = await fetch(`${this.urlREST}${path}`, {
      method: 'POST',
      headers: auth ? this._authHeaders() : this._baseHeaders(),
      body: JSON.stringify(body || {}),
    });
    // 429 = the cloud is rate-limiting us. Enter a cooldown so we stop hammering
    // (which only prolongs the limit) until it clears.
    if (res.status === 429) {
      const retryAfter = parseInt(res.headers.get('retry-after'), 10);
      const cooldownMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : HomematicIPClient.RATE_LIMIT_COOLDOWN_MS;
      this._rateLimitedUntil = Date.now() + cooldownMs;
      this.error(`Rate limited (HTTP 429); backing off for ${Math.round(cooldownMs / 1000)}s`);
    }
    return res;
  }

  // ---------------------------------------------------------------------------
  // Registration flow
  // ---------------------------------------------------------------------------

  /**
   * Step 1: ask the cloud to register us. Triggers the blinking blue button on
   * the access point. The user must press it before step 2 succeeds.
   */
  async requestConnection(deviceName = 'Homey') {
    const res = await this._post('/hmip/auth/connectionRequest', {
      deviceId: this.deviceId,
      deviceName,
      sgtin: this.accessPointId,
    }, { auth: false });

    if (res.status === 200) return true;
    const body = await HomematicIPClient._readBody(res);
    throw new HomematicRegistrationError(`connectionRequest failed (HTTP ${res.status}). ${body}`);
  }

  /**
   * Step 2: true once the user has pressed the blue button. While the request
   * is still pending the cloud returns HTTP 400 (e.g. errorCode INVALID_REQUEST),
   * which we treat as "keep waiting".
   */
  async isRequestAcknowledged() {
    const res = await this._post('/hmip/auth/isRequestAcknowledged', {
      deviceId: this.deviceId,
    }, { auth: false });
    return res.status === 200;
  }

  /** Reads a response body as text (for diagnostics), tolerating empty/non-JSON. */
  static async _readBody(res) {
    try {
      const text = await res.text();
      return text && text.length ? text : '(empty)';
    } catch (_) {
      return '(unreadable)';
    }
  }

  /** Step 3: exchange the acknowledged request for a long-lived auth token. */
  async requestAuthToken() {
    const res = await this._post('/hmip/auth/requestAuthToken', {
      deviceId: this.deviceId,
    }, { auth: false });
    if (!res.ok) {
      throw new HomematicRegistrationError(`requestAuthToken failed (HTTP ${res.status}).`);
    }
    const data = await res.json();
    this.authToken = data.authToken;
    return this.authToken;
  }

  /** Step 4: confirm the token and receive our clientId. */
  async confirmAuthToken() {
    const res = await this._post('/hmip/auth/confirmAuthToken', {
      deviceId: this.deviceId,
      authToken: this.authToken,
    }, { auth: false });
    if (!res.ok) {
      throw new HomematicRegistrationError(`confirmAuthToken failed (HTTP ${res.status}).`);
    }
    const data = await res.json();
    this.clientId = data.clientId;
    return this.clientId;
  }

  /**
   * Drives the full registration handshake, polling for the button press.
   * @param {object} opts
   * @param {string} [opts.deviceName]
   * @param {number} [opts.timeoutMs]  - how long to wait for the button press.
   * @param {number} [opts.intervalMs] - poll interval.
   * @param {() => void} [opts.onWaiting] - called once the LED is blinking.
   * @returns {Promise<{authToken: string, clientId: string, deviceId: string}>}
   */
  async register({
    deviceName = 'Homey', timeoutMs = 60000, intervalMs = 2000, onWaiting,
  } = {}) {
    await this.requestConnection(deviceName);
    if (onWaiting) onWaiting();

    const deadline = Date.now() + timeoutMs;
    // eslint-disable-next-line no-await-in-loop
    while (Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      if (await this.isRequestAcknowledged()) {
        // eslint-disable-next-line no-await-in-loop
        await this.requestAuthToken();
        // eslint-disable-next-line no-await-in-loop
        await this.confirmAuthToken();
        return { authToken: this.authToken, clientId: this.clientId, deviceId: this.deviceId };
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new HomematicRegistrationError('Timed out waiting for the access-point button to be pressed.');
  }

  // ---------------------------------------------------------------------------
  // State + control
  // ---------------------------------------------------------------------------

  /** Pulls the full system state (devices, groups, clients, home). */
  async getCurrentState() {
    const res = await this._post('/hmip/home/getCurrentState', {
      id: this.accessPointId,
      clientCharacteristics: this.clientCharacteristics,
    });
    if (res.status === 401 || res.status === 403) {
      throw new HomematicApiError('Authentication rejected. The access point may have been reset; re-pair the device.', res.status);
    }
    if (!res.ok) {
      throw new HomematicApiError(`getCurrentState failed (HTTP ${res.status}).`, res.status);
    }
    return res.json();
  }

  /** Sets the target temperature on a heating group (how thermostats are controlled). */
  async setGroupSetPointTemperature(groupId, setPointTemperature) {
    const res = await this._post('/hmip/group/heating/setSetPointTemperature', {
      groupId,
      setPointTemperature,
    });
    if (!res.ok) {
      throw new HomematicApiError(`setSetPointTemperature failed (HTTP ${res.status}).`, res.status);
    }
    return true;
  }

  /** Toggles a switching device (plug/relay). Kept for future driver reuse. */
  async setSwitchState(deviceId, on, channelIndex = 1) {
    const res = await this._post('/hmip/device/control/setSwitchState', {
      deviceId,
      channelIndex,
      on,
    });
    if (!res.ok) {
      throw new HomematicApiError(`setSwitchState failed (HTTP ${res.status}).`, res.status);
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Shared state (single poll + push refresh, broadcast to all devices)
  // ---------------------------------------------------------------------------

  /**
   * Backstop poll interval. The WebSocket is the primary source — it pushes
   * state changes AND periodic measurement updates, which we apply directly with
   * no cloud call. This poll only reconciles in case the socket silently misses
   * something; reconnects do their own catch-up fetch.
   */
  static POLL_INTERVAL_MS = 15 * 60 * 1000;

  /** Minimum time between full-state fetches, however chatty the WebSocket is. */
  static MIN_REFRESH_INTERVAL_MS = 10 * 1000;

  /** Small delay to coalesce a burst of events into a single fetch. */
  static REFRESH_DEBOUNCE_MS = 1000;

  /** How long to stop fetching after an HTTP 429, if no Retry-After is given. */
  static RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

  /** WebSocket keepalive ping interval (must be under the cloud's ~2 min idle timeout). */
  static PING_INTERVAL_MS = 30 * 1000;

  /** Fetches full state once, caches it, and broadcasts it via the 'state' event. */
  async refreshNow() {
    this._lastRefresh = Date.now();
    const state = await this.getCurrentState();
    this.latestState = state;
    this.emit('state', state);
    return state;
  }

  /**
   * Schedules a single shared refresh. Coalesces bursts (REFRESH_DEBOUNCE_MS)
   * and never fetches more often than MIN_REFRESH_INTERVAL_MS — so a chatty
   * WebSocket can't translate into a flood of cloud calls.
   */
  requestRefresh() {
    if (this._refreshTimer || this._closing) return;
    const now = Date.now();
    const wait = Math.max(
      HomematicIPClient.MIN_REFRESH_INTERVAL_MS - (now - this._lastRefresh),
      HomematicIPClient.REFRESH_DEBOUNCE_MS,
      this._rateLimitedUntil - now, // honour any active 429 cooldown
    );
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this.refreshNow().catch((err) => this.error(`State refresh failed: ${err.message}`));
    }, wait);
  }

  /** Starts the slow safety-net poll. Realtime changes still arrive via WebSocket. */
  startPolling(intervalMs = HomematicIPClient.POLL_INTERVAL_MS) {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => this.requestRefresh(), intervalMs);
  }

  /**
   * Applies WebSocket push events to the cached state in-place, with NO cloud
   * call — the event payload already contains the changed device/group/home.
   * This keeps realtime updates instant and free. If an event's shape is
   * unexpected (nothing merged), it falls back to a throttled fetch so we never
   * silently miss a change.
   */
  _applyEvents(events) {
    if (!this.latestState) {
      this.requestRefresh();
      return;
    }
    let merged = false;
    for (const evt of Object.values(events)) {
      if (evt && evt.device && evt.device.id) {
        if (!this.latestState.devices) this.latestState.devices = {};
        this.latestState.devices[evt.device.id] = evt.device;
        merged = true;
      }
      if (evt && evt.group && evt.group.id) {
        if (!this.latestState.groups) this.latestState.groups = {};
        this.latestState.groups[evt.group.id] = evt.group;
        merged = true;
      }
      if (evt && evt.home) {
        this.latestState.home = evt.home;
        merged = true;
      }
    }
    if (merged) this._emitStateDebounced();
    else this.requestRefresh();
  }

  /** Coalesces a burst of merged events into a single 'state' broadcast (no fetch). */
  _emitStateDebounced() {
    if (this._emitTimer || this._closing) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      this.emit('state', this.latestState);
    }, 500);
  }

  // ---------------------------------------------------------------------------
  // Realtime WebSocket
  // ---------------------------------------------------------------------------

  /**
   * Opens the push WebSocket. A change event triggers a single (debounced)
   * shared-state refresh rather than per-device fetches. Reconnects with
   * exponential backoff until disconnect() is called.
   */
  async connectWebSocket() {
    if (!this.urlWebSocket) await this.lookupHosts();
    this._closing = false;

    const ws = new WebSocket(this.urlWebSocket, {
      headers: {
        AUTHTOKEN: this.authToken,
        CLIENTAUTH: this.clientAuthToken,
      },
    });
    this._ws = ws;

    ws.on('open', () => {
      this.log('WebSocket connected');
      this._reconnectAttempts = 0;
      this._startKeepAlive();
      // On a *re*connect, catch up on anything missed while we were offline.
      // The first connect is already covered by the initial refresh in getClient.
      if (this._everConnected) this.requestRefresh();
      this._everConnected = true;
      this.emit('open');
    });

    ws.on('message', (data) => {
      const payload = HomematicIPClient._parseWsMessage(data);
      if (payload && payload.events) {
        // Apply the pushed data directly — no cloud call.
        this._applyEvents(payload.events);
      }
    });

    ws.on('error', (err) => {
      this.error(`WebSocket error: ${err.message}`);
      // Only emit if something is listening: emitting 'error' with no listener
      // throws and would crash the whole app process (Node EventEmitter rule).
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });

    ws.on('close', () => {
      this._stopKeepAlive();
      this.emit('close');
      if (!this._closing) this._scheduleReconnect();
    });
  }

  /**
   * Sends a periodic WebSocket ping so the cloud doesn't drop the connection
   * as "idle" (~2 min). Without this the socket reconnects constantly, and each
   * reconnect fires a catch-up getCurrentState — which silently burns the API
   * budget and eventually trips a 429. Pings are WebSocket frames, not REST
   * calls, so they don't count against the rate limit.
   */
  _startKeepAlive() {
    this._stopKeepAlive();
    this._pingTimer = setInterval(() => {
      if (this._ws && this._ws.readyState === WebSocket.OPEN) {
        try {
          this._ws.ping();
        } catch (_) { /* ignore */ }
      }
    }, HomematicIPClient.PING_INTERVAL_MS);
  }

  _stopKeepAlive() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  /** Closes the socket, stops polling, and cancels reconnection. */
  disconnect() {
    this._closing = true;
    for (const t of ['_reconnectTimer', '_refreshTimer', '_emitTimer', '_pollTimer', '_pingTimer']) {
      if (this[t]) {
        clearTimeout(this[t]);
        clearInterval(this[t]);
        this[t] = null;
      }
    }
    if (this._ws) {
      try {
        this._ws.terminate();
      } catch (_) { /* ignore */ }
      this._ws = null;
    }
  }

  /**
   * Reconnects with exponential backoff (15s, 30s, 60s, … capped at 5 min) so a
   * persistent failure (e.g. a temporary cloud block) does not turn into a tight
   * retry loop that looks like abuse.
   */
  _scheduleReconnect() {
    if (this._reconnectTimer || this._closing) return;
    const delay = Math.min(15000 * (2 ** this._reconnectAttempts), 5 * 60 * 1000);
    this._reconnectAttempts += 1;
    this.log(`Reconnecting WebSocket in ${Math.round(delay / 1000)}s...`);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connectWebSocket().catch((err) => this.error(`Reconnect failed: ${err.message}`));
    }, delay);
  }

  /**
   * The cloud sends UTF-8 JSON text frames. Some deployments prefix a small
   * binary header, so if a direct parse fails we fall back to parsing from the
   * first '{'. Unparseable frames (keep-alives) are ignored.
   */
  static _parseWsMessage(data) {
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    try {
      return JSON.parse(text);
    } catch (_) {
      const start = text.indexOf('{');
      if (start === -1) return null;
      try {
        return JSON.parse(text.slice(start));
      } catch (_err) {
        return null;
      }
    }
  }
}

module.exports = HomematicIPClient;
