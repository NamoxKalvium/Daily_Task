import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_THRESHOLDS,
  SensorValidationError,
  evaluateAnomalies,
} from '../src/anomalyDetector.js';

describe('IoT Energy Anomaly Detector (CI Gate)', () => {
  it('returns zero alerts for a nominal HVAC meter reading', () => {
    const alerts = evaluateAnomalies({
      sensorId: 'meter-hvac-01',
      powerWatts: 3400,
      voltageVolts: 230,
      powerFactor: 0.96,
      temperatureC: 35,
    });
    assert.deepEqual(alerts, []);
  });

  it('triggers HIGH_POWER_SPIKE and THERMAL_OVERLOAD for overloaded datacenter rack', () => {
    const alerts = evaluateAnomalies({
      sensorId: 'meter-dc-07',
      powerWatts: 18500,
      voltageVolts: 235,
      powerFactor: 0.94,
      temperatureC: 79,
    });
    assert.deepEqual(
      alerts.map((a) => a.type).sort(),
      ['HIGH_POWER_SPIKE', 'THERMAL_OVERLOAD']
    );
  });

  it('edge case: rejects NaN and Infinity sensor values instead of silently passing threshold checks', () => {
    assert.throws(
      () =>
        evaluateAnomalies({
          sensorId: 'meter-glitch-01',
          powerWatts: Number.NaN,
          voltageVolts: 230,
          powerFactor: 0.95,
        }),
      SensorValidationError
    );

    assert.throws(
      () =>
        evaluateAnomalies({
          sensorId: 'meter-glitch-02',
          powerWatts: 1200,
          voltageVolts: Number.POSITIVE_INFINITY,
          powerFactor: 0.95,
        }),
      SensorValidationError
    );
  });

  it('edge case: treats 0V reading as critical GRID_BROWNOUT rather than invalid or normal', () => {
    const alerts = evaluateAnomalies(
      {
        sensorId: 'meter-main-01',
        powerWatts: 0,
        voltageVolts: 0,
        powerFactor: 0,
      },
      DEFAULT_THRESHOLDS
    );
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'GRID_BROWNOUT');
    assert.equal(alerts[0].severity, 'critical');
  });
});
