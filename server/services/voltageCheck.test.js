// Does the battery monitor agree with the solar charger?
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkBatteryVoltage, confirmVoltageCheck, voltageIssueText, readableRecords } from './voltageCheck.js';

const NOW = 1796140877;            // seconds, as VRM gives them
const rec = (Device, instance, code, rawValue, ago = 0) => ({ Device, instance, code, rawValue, timestamp: NOW - ago });

// Trailer 575 as VRM returned it on Dec 1: the monitor's figures are 27 minutes old and frozen
const t575 = [
    rec('Battery Monitor', 512, 'V', 27.8, 1647), rec('Battery Monitor', 512, 'I', 0, 1647), rec('Battery Monitor', 512, 'SOC', 99, 1647),
    rec('Solar Charger', 279, 'ScV', 26.58), rec('Solar Charger', 279, 'ScS', 3),
    rec('System overview', 0, 'bv', 26.58), rec('System overview', 0, 'bc', 0, 1632), rec('System overview', 0, 'bs', 99, 1632),
];

test('a monitor the Cerbo itself has stopped using is out, on the first reading', () => {
    const c = checkBatteryVoltage(t575, 0);
    assert.deepEqual(c, { issue: 'monitor_out', monitor_v: 27.8, charger_v: 26.58, system_v: 26.58 });
    const vc = confirmVoltageCheck(c, null);
    assert.equal(vc.confirmed, true);
    assert.match(voltageIssueText(vc), /^Battery monitor reads 27\.8 V but the Cerbo and the solar charger measure 26\.6 V/);
});

// Readings from the fleet on the same morning: [monitor V, its age, charger V, system V, battery amps]
const healthy = [
    [27.0, 0, 27.33, 27.0, 15.4], [24.7, 157, 24.72, 24.7, 1.2], [26.2, 215, 26.57, 26.2, 22.6], [27.1, 31, 27.59, 27.1, 27.2],
    [27.1, 211, 27.51, 27.1, 28.4], [27.0, 594, 27.51, 27.0, 28.9], [26.9, 753, 27.22, 26.9, 18.5], [25.8, 379, 25.8, 25.8, 14.3],
    [26.43, 313, 26.41, 26.7, 4.6], [27.42, 57, 27.58, 27.1, 27.2],          // two battery monitors: the Cerbo uses the other one
];

test('charging trailers are not flagged: the charger reads above the monitor by what the cable loses', () => {
    for (const [mon, age, chg, sys, amps] of healthy) {
        const c = checkBatteryVoltage([rec('Battery Monitor', 512, 'V', mon, age), rec('Solar Charger', 279, 'ScV', chg), rec('System overview', 0, 'bv', sys, age)], amps);
        assert.equal(c.issue, null, `monitor ${mon} V, charger ${chg} V`);
    }
});

test('full sun: half a volt and more across the cable is still the cable', () => {
    const c = checkBatteryVoltage([rec('Battery Monitor', 512, 'V', 27.4), rec('Solar Charger', 279, 'ScV', 28.2), rec('System overview', 0, 'bv', 27.4)], 44);
    assert.equal(c.issue, null);
});

test('a monitor reading old at dusk is not compared with the charger now', () => {
    // twelve minutes ago the battery was still at absorption voltage; the Cerbo's own figure is the monitor's
    const c = checkBatteryVoltage([rec('Battery Monitor', 512, 'V', 28.3, 720), rec('Solar Charger', 279, 'ScV', 27.2), rec('System overview', 0, 'bv', 28.3, 720)], 0);
    assert.equal(c.issue, null);
});

test('monitor above the charger at the same moment: reported on the second reading running', () => {
    const recs = [rec('Battery Monitor', 512, 'V', 27.6, 60), rec('Solar Charger', 279, 'ScV', 26.6), rec('System overview', 0, 'bv', 27.6, 60)];
    const c = checkBatteryVoltage(recs, 2);
    assert.equal(c.issue, 'monitor_high');
    const first = confirmVoltageCheck(c, null);
    assert.equal(first.confirmed, false);
    assert.equal(voltageIssueText(first), null);
    const second = confirmVoltageCheck(c, first);
    assert.equal(second.confirmed, true);
    assert.match(voltageIssueText(second), /one of them is wrong/);
    // and it has to be the same disagreement both times
    assert.equal(confirmVoltageCheck(c, { issue: 'charger_high', confirmed: true }).confirmed, false);
});

test('charger above the monitor by more than the cable loses', () => {
    const recs = [rec('Battery Monitor', 512, 'V', 26.4, 30), rec('Solar Charger', 279, 'ScV', 28.2), rec('System overview', 0, 'bv', 26.4, 30)];
    assert.equal(checkBatteryVoltage(recs, 20).issue, 'charger_high');       // 1.8 V apart, the cable accounts for 0.4
    assert.match(voltageIssueText(confirmVoltageCheck(checkBatteryVoltage(recs, 20), { issue: 'charger_high' })), /check the battery connections/);
});

test('two chargers: a monitor that agrees with either is not at odds', () => {
    const recs = [rec('Battery Monitor', 512, 'V', 26.9), rec('Solar Charger', 279, 'ScV', 25.1), rec('Solar Charger', 280, 'ScV', 27.0)];
    assert.equal(checkBatteryVoltage(recs, 5).issue, null);
});

test('nothing to compare, nothing said', () => {
    assert.equal(checkBatteryVoltage([rec('Battery Monitor', 512, 'V', 26.9)], 0), null);
    assert.equal(checkBatteryVoltage([rec('Solar Charger', 279, 'ScV', 26.9), rec('System overview', 0, 'bv', 26.9)], 0), null);
    assert.equal(checkBatteryVoltage([rec('Battery Monitor', 512, 'V', ''), rec('Solar Charger', 279, 'ScV', 26.9)], 0), null);
    assert.equal(confirmVoltageCheck(null), null);
    assert.equal(confirmVoltageCheck({ issue: null, monitor_v: 26.9, charger_v: 27 }), null);
});

test("a monitor that is out is left out of what is read: the Cerbo's own voltage is what remains", () => {
    const { records, check } = readableRecords(t575);
    assert.equal(check.issue, 'monitor_out');
    const first = (code) => records.find(r => r.code === code && r.Device !== 'Gateway')?.rawValue ?? null;
    assert.equal(first('V'), null);
    assert.equal(first('bv'), 26.58);
    assert.equal(first('ScV'), 26.58);
    for (const code of ['I', 'SOC', 'bc', 'bs']) assert.equal(first(code), null, code);
    // a healthy trailer's readings come back as they are
    const ok = [rec('Battery Monitor', 512, 'V', 27.0), rec('Battery Monitor', 512, 'I', 15.4), rec('Solar Charger', 279, 'ScV', 27.33), rec('System overview', 0, 'bv', 27.0), rec('System overview', 0, 'bs', 88)];
    assert.equal(readableRecords(ok).records.length, ok.length);
    assert.equal(readableRecords(ok).check.issue, null);
});

test('where the Cerbo runs the charger, the charger only repeats the BMS voltage: nothing is judged', () => {
    // Trailer 5020, charging at 35 A: the shunt measures 26.96 V, the BMS says 26.2 V, and the charger and
    // the Cerbo both report the BMS's number. Read as three witnesses, the shunt looked like the odd one out.
    const recs = [rec('Battery Monitor', 279, 'V', 26.96), rec('Battery Monitor', 512, 'V', 26.2), rec('Solar Charger', 288, 'ScV', 26.2), rec('Solar Charger', 288, 'ScS', 252), rec('System overview', 0, 'bv', 26.2)];
    assert.equal(checkBatteryVoltage(recs, 35.7), null);
    assert.equal(readableRecords(recs).records.length, recs.length);
    // the same readings without external control are still caught
    assert.equal(checkBatteryVoltage(recs.map(r => r.code === 'ScS' ? { ...r, rawValue: 3 } : r), 35.7).issue, 'monitor_out');
    // DVCC switched on, charger state not yet sent
    assert.equal(checkBatteryVoltage([...recs.filter(r => r.code !== 'ScS'), rec('Gateway', 0, 'bol', 1)], 35.7), null);
});
