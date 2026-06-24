/* eslint-disable max-classes-per-file */

'use strict';

/**
 * Thrown when registration with the Homematic IP cloud fails (bad SGTIN,
 * wrong PIN, or the access-point button was never pressed).
 */
class HomematicRegistrationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HomematicRegistrationError';
  }
}

/**
 * Thrown when an authenticated API call fails (expired/invalid auth token,
 * lookup failure, or an HTTP error from the cloud).
 */
class HomematicApiError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.name = 'HomematicApiError';
    this.statusCode = statusCode;
  }
}

module.exports = { HomematicRegistrationError, HomematicApiError };
