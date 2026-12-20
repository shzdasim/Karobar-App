'use strict';

// Backend crash restart policy: exponential backoff, capped, and a
// circuit breaker so a permanently broken backend cannot spin the
// shop PC forever — after maxRestarts inside the window it stops
// and the startup-error dialog path takes over.
// Pure decision for Electron main — unit-testable without Electron.
function nextBackendRestart(attempt, {
  baseMs = 2000, maxMs = 60000, maxRestarts = 5,
} = {}) {
  const n = Number(attempt) || 0;
  if (n >= maxRestarts) return { restart: false, delayMs: 0 };
  return {
    restart: true,
    delayMs: Math.min(baseMs * 2 ** n, maxMs),
  };
}

module.exports = { nextBackendRestart };
