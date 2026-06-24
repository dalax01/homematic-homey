'use strict';

/**
 * Shared utilities for the Homematic IP app.
 * Mirrors the logging conventions used across the project so log output is
 * consistent and easy to scan.
 */

/**
 * ANSI color codes for consistent, colorized logging.
 */
const LOG_COLORS = {
  INFO: '\x1b[36m', // Cyan - informational steps/progress
  SUCCESS: '\x1b[32m', // Green - successful completions
  WARNING: '\x1b[33m', // Yellow - warnings
  ERROR: '\x1b[31m', // Red - errors/failures
  SYSTEM: '\x1b[35m', // Magenta - system operations and state changes
  COMMAND: '\x1b[38;5;136m', // Brown - command sending and execution
  CAPABILITY: '\x1b[38;5;27m', // Blue - capability-related messages
  FLOW: '\x1b[38;5;172m', // Orange - Flow condition checks
  BOLD: '\x1b[1m',
  RESET: '\x1b[0m',
};

/**
 * Wraps a message in an ANSI color and resets afterwards.
 * @param {string} color - a value from LOG_COLORS
 * @param {string} message
 * @returns {string}
 */
function colorize(color, message) {
  return `${color}${message}${LOG_COLORS.RESET}`;
}

/**
 * Resolves after the given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { LOG_COLORS, colorize, sleep };
