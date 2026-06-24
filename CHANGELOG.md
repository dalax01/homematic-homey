# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.0.1] - 2026-06-24

Initial **alpha** release — largely untested, provided **as-is with no warranty
and no support**.

### Added
- Connection to the **Homematic IP Cloud** via a Cloud Access Point (HmIP-HAP):
  host lookup, client registration (SGTIN + optional system PIN + blue-button
  press), persisted auth token, and a realtime WebSocket. Clients register as
  *"Homey (Homematic IP app)"*.
- **Thermostat** driver — radiator valves and wall thermostats (e.g. HmIP-WTH,
  HmIP-BWTH), detected structurally by their heating setpoint channel.
  Capabilities: measured temperature, target temperature (control via the
  HEATING group), humidity (when reported), and a low-battery alarm for
  battery-powered models only (mains models show no battery).
- **Switch (metered)** driver — read-only monitoring of switch-measuring
  actuators (e.g. HmIP-FSM16): on/off state, live power, cumulative energy.
- Pairing via Homey's `login_credentials` template (SGTIN + PIN); registrations
  are reused so the button press is only needed once per access point.

### Connection management (rate-limit friendly)
- **One shared, push-first connection per access point.** WebSocket events
  (state changes and periodic measurements) are applied directly with no cloud
  call and broadcast to all devices.
- `getCurrentState` is used only on connect, as a reconnect catch-up, and a slow
  **15-minute** backstop poll — so steady-state polling is near zero.
- **HTTP 429** handling: backs off for `Retry-After` (or 5 minutes) instead of
  retrying.
- WebSocket reconnects use **exponential backoff** (15s → 5 min cap) to avoid
  hammering the cloud during an outage or temporary block.
