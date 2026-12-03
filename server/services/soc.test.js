// Battery percentage from voltage: the LiFePO4 curve, and how fast the figure may move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { socFromVoltage, estimateSoc, checkedSoc, storedSocSql, withOwnSoc } from './soc.js';

const CAP = 11776;                       // Wh
const MIN = 60 * 1000, HOUR = 60 * MIN;
const near = (a, b, tol = 0.11) => assert.ok(Math.abs(a - b) <= tol, `${a} is not about ${b}`);

test('the usual LiFePO4 chart for a 25.6 V pack', () => {
    assert.equal(socFromVoltage(27.2), 100);
    assert.equal(socFromVoltage(28.4), 100);                // charging voltage: still just "full"
    assert.equal(socFromVoltage(26.8), 90);
    assert.equal(socFromVoltage(26.4), 70);
    assert.equal(socFromVoltage(26.0), 40);
    assert.equal(socFromVoltage(25.6), 20);
    assert.equal(socFromVoltage(24.0), 10);
    assert.equal(socFromVoltage(22.4), 0);                  // where this pack's BMS cuts off
    assert.equal(socFromVoltage(21.0), 0);
});

test('between the chart’s points the figure is read off the line', () => {
    near(socFromVoltage(26.5), 76.3);
    near(socFromVoltage(26.6), 81.7);
    near(socFromVoltage(26.9), 92.5);
    near(socFromVoltage(25.8), 31.7);
    near(socFromVoltage(25.0), 16.3);
    assert.ok(socFromVoltage(26.1) > socFromVoltage(26.0) && socFromVoltage(26.1) < socFromVoltage(26.2));
});

test('a reading that is no voltage at all gives no figure', () => {
    for (const v of [null, undefined, '', 'abc', 0, 3.3, 99]) assert.equal(socFromVoltage(v), null, String(v));
    assert.equal(estimateSoc({ voltage: null, powerW: 0 }, { soc: 50, at: 0 }, HOUR, CAP), null);
});

test('with nothing to go on, the figure is what the voltage says', () => {
    near(estimateSoc({ voltage: 26.5, powerW: -120, chargeState: 0 }, null, 0, CAP), 76.25);
    near(estimateSoc({ voltage: 26.5, powerW: -120, chargeState: 0 }, { soc: 20, at: 0 }, 7 * HOUR, CAP), 76.25);   // too old to build on
});

test('the charger reporting float means full, whatever the voltage has settled to', () => {
    assert.equal(estimateSoc({ voltage: 26.9, powerW: 0, chargeState: 5 }, { soc: 71, at: 0 }, 5 * MIN, CAP), 100);
    assert.equal(estimateSoc({ voltage: 27.4, powerW: -104, chargeState: 5 }, null, 0, CAP), 100);
    // ...but a float flag on a pack sitting at 25.3 V is not a full battery
    near(estimateSoc({ voltage: 25.26, powerW: 0, chargeState: 5 }, null, 0, CAP), 17.9, 0.2);
});

test('charging voltage does not make a half-empty battery look full', () => {
    // 45% at dawn; the sun comes up and pushes the pack to 26.9 V (92% on the chart) with 900 W going in
    const got = estimateSoc({ voltage: 26.9, powerW: 900, chargeState: 3 }, { soc: 45, at: 0 }, 5 * MIN, CAP);
    assert.ok(got > 45 && got < 47, `went to ${got}`);
    // after an hour of that it has risen by about what 900 W could do, not to 92
    let soc = 45;
    for (let t = 5; t <= 60; t += 5) soc = estimateSoc({ voltage: 26.9, powerW: 900, chargeState: 3 }, { soc, at: (t - 5) * MIN }, t * MIN, CAP);
    assert.ok(soc > 52 && soc < 60, `after an hour: ${soc}`);
});

test('after dusk the figure comes down at the pace of the load, towards what the voltage says', () => {
    // full at dusk; the pack settles to 26.5 V (76%) under a 120 W load
    let soc = 100;
    const at = (t) => estimateSoc({ voltage: 26.5, powerW: -120, chargeState: 0 }, { soc, at: (t - 5) * MIN }, t * MIN, CAP);
    soc = at(5);
    assert.ok(soc > 99 && soc < 100, `first reading: ${soc}`);
    for (let t = 10; t <= 60; t += 5) soc = at(t);
    assert.ok(soc > 95 && soc < 98, `after an hour: ${soc}`);
    for (let t = 65; t <= 14 * 60; t += 5) soc = at(t);
    near(soc, 76.25);                                         // by morning it is where the voltage puts it
});

test('a low reading is taken at once, and stays while nothing is charging it', () => {
    assert.equal(estimateSoc({ voltage: 25.6, powerW: -120, chargeState: 0 }, { soc: 64, at: 0 }, 5 * MIN, CAP), 20);
    assert.equal(estimateSoc({ voltage: 24.0, powerW: 0, chargeState: 0 }, { soc: 20, at: 0 }, 5 * MIN, CAP), 10);
    // ...and the morning sun lifting the voltage does not clear it straight away
    const got = estimateSoc({ voltage: 26.6, powerW: 400, chargeState: 3 }, { soc: 20, at: 0 }, 5 * MIN, CAP);
    assert.ok(got > 20 && got < 21, `went to ${got}`);
});

test('no power figure: the figure still drifts to the voltage, slowly', () => {
    const up = estimateSoc({ voltage: 26.8, powerW: null, chargeState: 3 }, { soc: 60, at: 0 }, HOUR, CAP);
    near(up, 61);
    const down = estimateSoc({ voltage: 26.4, powerW: undefined, chargeState: 0 }, { soc: 90, at: 0 }, HOUR, CAP);
    near(down, 88);
});

test('the figure never leaves 0 to 100', () => {
    assert.equal(estimateSoc({ voltage: 27.3, powerW: 1200, chargeState: 4 }, { soc: 99.9, at: 0 }, HOUR, CAP), 100);
    assert.equal(estimateSoc({ voltage: 22.0, powerW: -500, chargeState: 0 }, { soc: 3, at: 0 }, HOUR, CAP), 0);
});

test('the battery bank: by what the Cerbo reports, else by number (5011 on carry two 314 Ah packs)', async () => {
    const { batteryFor, noteBatteryBuild, TRAILER_SPECS } = await import('../config.js');
    assert.equal(batteryFor('Trailer 585').total_wh, TRAILER_SPECS.battery.total_wh);
    assert.equal(batteryFor('Trailer 5001').total_ah, 460);
    // 5011 to 5020 report about 630 Ah from their BMS (checked against VRM on 2026-12-02)
    assert.equal(batteryFor('Trailer 5011').total_ah, 628);
    assert.equal(batteryFor('Trailer 5018').total_ah, 628);
    assert.equal(batteryFor('Trailer 6000').total_ah, 628);
    assert.equal(batteryFor('trailer 6012').total_wh, 16077);
    assert.equal(batteryFor('RK211-206').total_ah, 460);
    assert.equal(batteryFor(null).total_ah, 460);
    // what the Cerbo reports decides before the number does, either way
    noteBatteryBuild('Trailer 640', 'new');
    assert.equal(batteryFor('trailer 640 ').total_ah, 628);
    noteBatteryBuild('Trailer 6002', 'standard');
    assert.equal(batteryFor('Trailer 6002').total_ah, 460);
    noteBatteryBuild('Trailer 640', 'something else');
    assert.equal(batteryFor('Trailer 640').total_ah, 628);
    // a bigger bank moves less for the same charge
    const small = estimateSoc({ voltage: 26.9, powerW: 900, chargeState: 3 }, { soc: 45, at: 0 }, HOUR, batteryFor('Trailer 585').total_wh);
    const big = estimateSoc({ voltage: 26.9, powerW: 900, chargeState: 3 }, { soc: 45, at: 0 }, HOUR, batteryFor('Trailer 6001').total_wh);
    assert.ok(big < small, `${big} vs ${small}`);
});

test('standard build: the BMS figure stands where the curve is too flat to argue with it', () => {
    // every resting pack at 26.5 V read 76% from voltage; the BMS's own figure is shown instead
    assert.equal(checkedSoc(12, { voltage: 26.5, powerW: -110, chargeState: 0 }), 12);
    assert.equal(checkedSoc(5, { voltage: 26.3, powerW: -119, chargeState: 252 }), 5);
    assert.equal(checkedSoc(88, { voltage: 26.5, powerW: -40, chargeState: 252 }), 88);
    // while charging, the voltage reads high: the BMS figure stands
    assert.equal(checkedSoc(45, { voltage: 27.9, powerW: 900, chargeState: 252 }), 45);
});

test('standard build: a pack at the low knee is low, whatever the BMS says', () => {
    // 25.6 V at rest is 20% on the curve: a BMS saying 60% has drifted high
    assert.equal(checkedSoc(60, { voltage: 25.6, powerW: -120, chargeState: 0 }), 20);
    assert.equal(checkedSoc(60, { voltage: 25.6, powerW: null, chargeState: 0 }), 20);
    // ...but a lower BMS figure is kept
    assert.equal(checkedSoc(8, { voltage: 25.6, powerW: -120, chargeState: 0 }), 8);
    // ...and the knee is not judged while the sun is lifting the voltage off it
    assert.equal(checkedSoc(60, { voltage: 25.6, powerW: 300, chargeState: 3 }), 60);
});

test('standard build: float near full means full', () => {
    assert.equal(checkedSoc(64, { voltage: 26.9, powerW: 0, chargeState: 5 }), 100);
    // a float flag on a pack at 25.3 V is not a full battery
    near(checkedSoc(64, { voltage: 25.26, powerW: 0, chargeState: 5 }), 17.9, 0.2);
});

test('standard build: no usable BMS figure gives none (the voltage estimate is used instead)', () => {
    for (const v of [null, undefined, '', 'abc', -1, 101]) assert.equal(checkedSoc(v, { voltage: 26.5 }), null, String(v));
    // no voltage: the BMS figure as it is
    assert.equal(checkedSoc(42, { voltage: null }), 42);
    assert.equal(checkedSoc('37.5', {}), 37.5);
});

test('stored BMS figures are taken as recorded, not put back on the curve', () => {
    assert.match(storedSocSql('ss'), /IN \('voltage', 'measured', 'bms'\)/);
    const row = { battery_voltage: 26.5, battery_soc: 12, raw_battery: { soc_from: 'bms' } };
    assert.equal(withOwnSoc(row), row);
    // an old row with no source is still put on the curve
    const old = withOwnSoc({ battery_voltage: 26.5, battery_soc: 12 });
    near(old.battery_soc, 76.25);
    assert.equal(old.battery_soc_reported, 12);
});
