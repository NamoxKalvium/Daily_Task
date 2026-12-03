# Day 7 – CI Pipeline (IoT Energy Dashboard)

GitHub Actions CI workflow (`.github/workflows/iot-energy-ci.yml`) and test suite for the **IoT energy dashboard** anomaly-detection engine.

## Workflow Summary

- **Triggers**: `push` (`main`, `day-07-*`) and `pull_request` (`main`) when `.github/workflows/iot-energy-ci.yml` or `day-07-ci-pipeline-iot-energy/**` changes.
- **Jobs & Steps** (`ubuntu-latest`, Node `22.x`):
  1. `actions/checkout@v4` & `actions/setup-node@v4` with npm cache keyed on `package-lock.json`.
  2. `npm ci` — deterministic locked dependency install.
  3. `npm run lint` — ESLint (`eslint.config.js`) enforcing `eqeqeq`, `no-unused-vars`, `no-var`, and `prefer-const`.
  4. `npm test` — `node --test test/*.test.js` verifying nominal readings, anomaly triggers, and sensor edge cases.

## Compact Implementation Note: How CI Blocks Bad Changes

Each step in `.github/workflows/iot-energy-ci.yml` runs sequentially with fail-fast semantics. If ESLint detects a syntax/style defect or `node --test` fails an assertion, the step exits with a non-zero code (`1`), halting subsequent steps and marking the `Install, Lint & Test` check as **Failed** on the Pull Request. With GitHub branch protection requiring this status check on `main`, broken threshold edits or unvalidated sensor logic cannot be merged.

## Failing-Test Scenario

`npm run test:failing-demo` (`scripts/simulate-bad-change.js`) simulates a developer typo that changes `maxPowerWatts` from `15,000W` to `150,000W`:
- An `18,500W` datacenter rack reading produces **zero** `HIGH_POWER_SPIKE` alerts.
- `assert.equal(...)` throws `AssertionError [ERR_ASSERTION]: CI BLOCKED MERGE: Expected HIGH_POWER_SPIKE alert for 18,500W reading, but none was triggered!` and exits with code `1`.

## Edge Cases Demonstrated

1. **`NaN` / `Infinity` sensor register corruption**: In JavaScript, `NaN > 15000` and `NaN < 200` both evaluate to `false`, so naive threshold checks silently return `[]` (no alerts!). `validateSensorReading()` enforces `Number.isFinite()` and throws `SensorValidationError`.
2. **`0V` grid brownout**: `voltageVolts === 0` is accepted (within `0..500V`) and immediately emits a `critical` `GRID_BROWNOUT` alert rather than being dropped as invalid.

## Run Locally

```bash
npm ci
npm run lint
npm test
npm run test:failing-demo   # Expects exit code 1
```
