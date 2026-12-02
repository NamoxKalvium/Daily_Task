import assert from 'node:assert/strict';
import { DEFAULT_THRESHOLDS, evaluateAnomalies } from '../src/anomalyDetector.js';

/**
 * Simulates a broken PR where a developer accidentally adds an extra zero
 * to `maxPowerWatts` (150_000W instead of 15_000W), causing a dangerous
 * 18.5 kW spike to go undetected.
 */
const regressedThresholds = {
  ...DEFAULT_THRESHOLDS,
  maxPowerWatts: 150_000,
};

console.log('Simulating bad PR change: maxPowerWatts = 150000 (expected 15000)...');

const alerts = evaluateAnomalies(
  {
    sensorId: 'meter-dc-07',
    powerWatts: 18_500,
    voltageVolts: 235,
    powerFactor: 0.94,
  },
  regressedThresholds
);

assert.equal(
  alerts.some((a) => a.type === 'HIGH_POWER_SPIKE'),
  true,
  'CI BLOCKED MERGE: Expected HIGH_POWER_SPIKE alert for 18,500W reading, but none was triggered!'
);
