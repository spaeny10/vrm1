// What battery a trailer carries, and whose percentage to show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readBattery, batteryFindings, cerboStartedAt, hourlySoc, coldChargeFinding } from './battery.js';

const T = 1796246719;
const rec = (Device, instance, code, rawValue, description = code, formattedValue = String(rawValue)) => ({ Device, instance, code, rawValue, description, formattedValue, timestamp: T });
const bmv = (soc, extra = []) => [rec('Battery Monitor', 279, 'V', 26.72), rec('Battery Monitor', 279, 'I', -1.3), rec('Battery Monitor', 279, 'CE', -157.1), rec('Battery Monitor', 279, 'SOC', soc), rec('Battery Monitor', 279, 'H1', -326), rec('Battery Monitor', 279, 'H6', -667.9), ...extra];
const bms = (soc, extra = []) => [rec('Battery Monitor', 512, 'V', 26.7), rec('Battery Monitor', 512, 'I', 0), rec('Battery Monitor', 512, 'SOC', soc), rec('Battery Monitor', 512, 'mcV', 3.34), rec('Battery Monitor', 512, 'McV', 3.34), rec('Battery Monitor', 512, 'BT', 17), ...extra];
const newBms = (soc, extra = []) => bms(soc, [rec('Battery Monitor', 512, 'SOH', 100), rec('Battery Monitor', 512, 'mon', 2), rec('Battery Monitor', 512, 'mof', 0), rec('Battery Monitor', 512, 'ca', 473), rec('Battery Monitor', 512, 'Bm', 'LVaiiey'), ...extra]);
const system = (bs) => [rec('System overview', 0, 'bs', bs), rec('System overview', 0, 'bv', 26.7)];

test('Trailer 5016 as VRM returned it: the new build, and the percentage is the measured one', () => {
    const b = readBattery([...bmv(75, [rec('Battery Monitor', 279, 'ca', 628)]), ...newBms(75), ...system(75), rec('Solar Charger', 288, 'ScERR', 0, 'Error code', 'No error')]);
    assert.equal(b.build, 'new');
    assert.equal(b.measured_soc, 75);
    assert.deepEqual([b.shunt.instance, b.shunt.soc, b.shunt.capacity_ah], [279, 75, 628]);
    assert.deepEqual([b.bms.instance, b.bms.soh, b.bms.modules_online, b.bms.remaining_ah, b.bms.manufacturer], [512, 100, 2, 473, 'LVaiiey']);
    assert.equal(b.shunt_out_of_step, null);
    assert.equal(b.charger_error, null);
    assert.deepEqual(b.alarms, []);
});

test('the standard build keeps OMNI\'s own percentage: nothing measured is offered', () => {
    const b = readBattery([...bms(35), ...system(35)]);
    assert.equal(b.build, 'standard');
    assert.equal(b.measured_soc, null);
    assert.equal(b.system_soc, 35);
    // a shunt on a standard battery (Trailer 577) does not make it the new build
    assert.equal(readBattery([...bmv(95.5), ...bms(99), ...system(99)]).build, 'standard');
    assert.equal(readBattery([]).build, null);                 // nothing listed, nothing claimed
});

test('a shunt nobody set up reads 100% while the battery is at 34%: said, and not used', () => {
    // Trailer 5012
    const b = readBattery([...bmv(100), ...newBms(34), ...system(34)]);
    assert.equal(b.measured_soc, 34);
    assert.deepEqual(b.shunt_out_of_step, { shunt: 100, bms: 34 });
    // 5017: 40.6 against 42 is the two agreeing
    assert.equal(readBattery([...bmv(40.6), ...newBms(42), ...system(42)]).shunt_out_of_step, null);
});

test('the Cerbo using the shunt as its battery monitor (Trailer 5015): its figure is the one VRM shows', () => {
    const b = readBattery([...bmv(99.9), rec('Battery Monitor', 512, 'mon', 2), rec('Battery Monitor', 512, 'mcV', 3.4), ...system(99.9)]);
    assert.equal(b.build, 'new');
    assert.equal(b.measured_soc, 99.9);
    // and with no system figure at all, the BMS's own
    assert.equal(readBattery([...newBms(61)]).measured_soc, 61);
});

test('alarms and charger errors are read from the codes VRM actually sends', () => {
    const b = readBattery([...newBms(50, [rec('Battery Monitor', 512, 'ACI', 2, 'Cell Imbalance alarm', 'Alarm'), rec('Battery Monitor', 512, 'ALT', 1, 'Low battery temperature alarm', 'Warning'), rec('Battery Monitor', 512, 'ASoc', 2, 'Low state-of-charge alarm', 'Alarm')]),
        rec('Solar Charger', 288, 'ScERR', 33, 'Error code', '#33 Input voltage too high')]);
    assert.deepEqual(b.alarms, ['Cell Imbalance']);            // a warning is not an alarm; the BMS's low-charge flag is left out
    assert.equal(b.charger_error, '#33 Input voltage too high');
});

test('a cold battery is its own thing: watched, and attention only once it is also low', () => {
    // Trailer 560, 4 Dec 2026: cells at 4 °C, the BMS's low charge temperature alarm up, charging still allowed
    const cold = readBattery([...bms(83, [rec('Battery Monitor', 512, 'ALCT', 2, 'Low charge temperature alarm', 'Alarm'), rec('Battery Monitor', 512, 'mcc', 80)])]);
    assert.deepEqual([cold.alarms, cold.cold_charge, cold.other_alarms, cold.bms.charge_limit_a], [['Low charge temperature'], true, [], 80]);
    assert.deepEqual(coldChargeFinding(cold, 83, '39°F'), { level: 'watch', text: 'Battery cold (39°F): BMS low charge temperature alarm' });
    // the same battery run down: now it matters that it is cold
    assert.deepEqual(coldChargeFinding(cold, 35.4, '39°F'), { level: 'attention', text: 'Battery cold (39°F) and at 35%: BMS low charge temperature alarm' });
    assert.equal(coldChargeFinding(cold, 40, '39°F').level, 'watch');
    // how full it is not known: it is not called low
    assert.deepEqual(coldChargeFinding(cold, null, null), { level: 'watch', text: 'Battery cold: BMS low charge temperature alarm' });
    // the BMS has stopped the chargers altogether
    const stopped = readBattery([...bms(70, [rec('Battery Monitor', 512, 'ALCT', 2, 'Low charge temperature alarm', 'Alarm'), rec('Battery Monitor', 512, 'mcc', 0)])]);
    assert.equal(coldChargeFinding(stopped, 70, '30°F').text, 'Battery cold (30°F): BMS low charge temperature alarm, charging stopped until it warms');
    // another alarm beside it stays an alarm
    const both = readBattery([...bms(60, [rec('Battery Monitor', 512, 'ALCT', 2, 'Low charge temperature alarm', 'Alarm'), rec('Battery Monitor', 512, 'ACI', 2, 'Cell Imbalance alarm', 'Alarm')])]);
    assert.deepEqual([both.cold_charge, both.other_alarms, both.alarms], [true, ['Cell Imbalance'], ['Low charge temperature', 'Cell Imbalance']]);
    // a warning is not the alarm, and no alarm is no finding
    const warned = readBattery([...bms(60, [rec('Battery Monitor', 512, 'ALCT', 1, 'Low charge temperature alarm', 'Warning')])]);
    assert.deepEqual([warned.cold_charge, coldChargeFinding(warned, 30, '41°F')], [false, null]);
    assert.equal(coldChargeFinding(null, 30, null), null);
});

test('what the battery says about itself', () => {
    const f = (extra) => batteryFindings(readBattery(newBms(50, extra)));
    assert.deepEqual(f([]), { attention: [], watch: [] });
    assert.deepEqual(batteryFindings(readBattery([...bms(50), rec('Battery Monitor', 512, 'mon', 1), rec('Battery Monitor', 512, 'mof', 1)])).attention, ['1 of 2 battery modules offline']);
    const apart = batteryFindings(readBattery([rec('Battery Monitor', 512, 'mon', 2), rec('Battery Monitor', 512, 'mcV', 3.21), rec('Battery Monitor', 512, 'McV', 3.47), rec('Battery Monitor', 512, 'SOH', 76)]));
    assert.deepEqual(apart.watch, ['Battery cells 0.26 V apart (3.21 to 3.47 V)', 'Battery health 76%']);
    assert.deepEqual(batteryFindings(null), { attention: [], watch: [] });
});

test('when the Cerbo last started', () => {
    assert.equal(cerboStartedAt([rec('Gateway', 0, 'mu', 44)]), (T - 44) * 1000);
    assert.equal(cerboStartedAt([rec('Gateway', 0, 'v', 'v3.86')]), null);
});

test('VRM\'s hourly percentages, one per hour, with anything that is not a percentage dropped', () => {
    const H = 3600000, h0 = 498957;
    const hours = hourlySoc([[h0 * H, 47.2], [(h0 + 1) * H + 120000, 52.04], [(h0 + 2) * H, null], [(h0 + 3) * H, 140], ['x', 50], [(h0 + 1) * H + 900000, 53]]);
    assert.deepEqual(hours, [[h0, 47.2], [h0 + 1, 53]]);          // the later figure in an hour stands
    assert.deepEqual(hourlySoc(), []);
});

test('Trailer 5015: the BMS stopped talking to the Cerbo; the build is still known and the Cerbo\'s figure is shown', () => {
    const old = (code, v) => ({ ...rec('Battery Monitor', 512, code, v), timestamp: T - 1291852 });
    const listed = [...bmv(99.8), ...system(99.8), old('V', 26.6), old('SOC', 0), old('mon', 2), old('mcV', 3.3)];
    const live = listed.filter(r => r.timestamp === T);
    const b = readBattery(live, listed);
    assert.equal(b.build, 'new');
    assert.equal(b.bms, null);
    assert.equal(b.measured_soc, 99.8);
    assert.equal(b.bms_silent_since, (T - 1291852) * 1000);
    // nothing listed that tells the build: nothing is claimed
    assert.equal(readBattery(bmv(80), bmv(80)).build, null);
    assert.equal(readBattery([...bms(40), ...system(40)]).bms_silent_since, null);
});
