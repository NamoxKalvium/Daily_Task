export const DEFAULT_THRESHOLDS = Object.freeze({
  maxPowerWatts: 15_000,
  minVoltageVolts: 200,
  maxVoltageVolts: 255,
  minPowerFactor: 0.75,
  maxTemperatureC: 75,
});

export class SensorValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SensorValidationError';
  }
}

/**
 * Validates raw IoT energy sensor telemetry.
 * Rejects non-finite numbers (NaN, Infinity) that would otherwise silently
 * evaluate comparisons like `NaN > 15000` to `false`.
 */
export function validateSensorReading(reading) {
  if (!reading || typeof reading !== 'object') {
    throw new SensorValidationError('Sensor reading must be an object.');
  }

  if (typeof reading.sensorId !== 'string' || reading.sensorId.trim().length < 3) {
    throw new SensorValidationError('sensorId must be at least 3 characters.');
  }

  const numericFields = [
    ['powerWatts', 0, 500_000],
    ['voltageVolts', 0, 500],
    ['powerFactor', 0, 1],
  ];

  for (const [field, min, max] of numericFields) {
    const val = reading[field];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new SensorValidationError(`${field} must be a finite number.`);
    }
    if (val < min || val > max) {
      throw new SensorValidationError(`${field} must be between ${min} and ${max}.`);
    }
  }

  if (reading.temperatureC !== undefined) {
    if (
      typeof reading.temperatureC !== 'number' ||
      !Number.isFinite(reading.temperatureC) ||
      reading.temperatureC < -40 ||
      reading.temperatureC > 120
    ) {
      throw new SensorValidationError('temperatureC must be a finite number between -40 and 120.');
    }
  }

  return {
    sensorId: reading.sensorId.trim(),
    powerWatts: reading.powerWatts,
    voltageVolts: reading.voltageVolts,
    powerFactor: reading.powerFactor,
    temperatureC: reading.temperatureC,
  };
}

/**
 * Evaluates a validated IoT energy reading against threshold rules and returns anomaly alerts.
 */
export function evaluateAnomalies(rawReading, thresholds = DEFAULT_THRESHOLDS) {
  const reading = validateSensorReading(rawReading);
  const alerts = [];

  if (reading.voltageVolts === 0) {
    alerts.push({
      type: 'GRID_BROWNOUT',
      severity: 'critical',
      message: `${reading.sensorId} reported 0V (possible grid outage or phase loss).`,
    });
  } else if (
    reading.voltageVolts < thresholds.minVoltageVolts ||
    reading.voltageVolts > thresholds.maxVoltageVolts
  ) {
    alerts.push({
      type: 'VOLTAGE_OUT_OF_RANGE',
      severity: 'high',
      message: `Line voltage ${reading.voltageVolts}V outside ${thresholds.minVoltageVolts}V-${thresholds.maxVoltageVolts}V.`,
    });
  }

  if (reading.powerWatts > thresholds.maxPowerWatts) {
    alerts.push({
      type: 'HIGH_POWER_SPIKE',
      severity: reading.powerWatts > 25_000 ? 'critical' : 'high',
      message: `Power draw ${reading.powerWatts}W exceeded ${thresholds.maxPowerWatts}W limit.`,
    });
  }

  if (reading.powerWatts > 500 && reading.powerFactor < thresholds.minPowerFactor) {
    alerts.push({
      type: 'LOW_POWER_FACTOR',
      severity: 'medium',
      message: `Power factor ${reading.powerFactor} below ${thresholds.minPowerFactor}.`,
    });
  }

  if (reading.temperatureC !== undefined && reading.temperatureC >= thresholds.maxTemperatureC) {
    alerts.push({
      type: 'THERMAL_OVERLOAD',
      severity: 'critical',
      message: `Enclosure temperature ${reading.temperatureC}C reached >= ${thresholds.maxTemperatureC}C.`,
    });
  }

  return alerts;
}
