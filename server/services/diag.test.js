// Which of a Cerbo's diagnostics are current readings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveRecords, goneDevices, misreadSolar } from './diag.js';

const NOW = 1796100000;            // seconds, as VRM gives them
const MIN = 60, HOUR = 3600, DAY = 86400;
const rec = (Device, instance, code, rawValue, ago) => ({ Device, instance, code, rawValue, timestamp: NOW - ago });
const first = (records, code) => records.find(r => r.code === code && r.Device !== 'Gateway')?.rawValue ?? null;

// Trailer 601 as VRM returned it: the charger that was replaced nine months ago is still listed, first
const replacedCharger = [
    rec('Gateway', 0, 'v', 'v3.67', 7 * HOUR),
    rec('Battery Monitor', 512, 'V', 26.3, 2 * MIN),
    rec('Solar Charger', 279, 'YT', 0, 283 * DAY), rec('Solar Charger', 279, 'YY', 0, 283 * DAY), rec('Solar Charger', 279, 'ScW', 0, 283 * DAY),
    rec('Solar Charger', 280, 'YT', 3.21, 2 * MIN), rec('Solar Charger', 280, 'YY', 1.64, 2 * MIN), rec('Solar Charger', 280, 'ScW', 0, 2 * MIN),
    rec('System overview', 0, 'Pdc', 0, 2 * MIN),
];

test('a replaced charger still listed in VRM is not read; the one in its place is', () => {
    assert.equal(first(replacedCharger, 'YT'), 0);                    // what reading them as they come gave
    const live = liveRecords(replacedCharger);
    assert.equal(first(live, 'YT'), 3.21);
    assert.equal(first(live, 'YY'), 1.64);
    assert.equal(live.some(r => r.instance === 279), false);
    assert.equal(live.some(r => r.Device === 'Gateway'), true);       // its settings are hours old and still its own
});

test('the dead device is named, and whether something has taken its place', () => {
    assert.deepEqual(goneDevices(replacedCharger).map(g => [g.device, g.instance, g.replaced]), [['Solar Charger', '279', true]]);
    const m = misreadSolar(replacedCharger);
    assert.equal(m.instance, 279);
    assert.equal(m.since, (NOW - 283 * DAY) * 1000);
    assert.equal(misreadSolar(liveRecords(replacedCharger)), null);
});

// Trailer 575: its BMS dropped off the Cerbo this morning. The charger still measures the battery.
const bmsDropped = [
    rec('Battery Monitor', 512, 'V', 27.9, 279 * MIN), rec('Battery Monitor', 512, 'SOC', 99, 279 * MIN), rec('Battery Monitor', 512, 'BT', 25, 279 * MIN),
    rec('Solar Charger', 279, 'YT', 2.3, 14 * MIN), rec('Solar Charger', 279, 'ScW', 0, 14 * MIN),
    rec('System overview', 0, 'bv', 26.48, 14 * MIN), rec('System overview', 0, 'bs', 99, 279 * MIN), rec('System overview', 0, 'bT', 23, 279 * MIN),
    rec('System overview', 0, 'Pdc', 0, 14 * MIN),
];

test('a device that stopped sending hours ago gives way to a live reading of the same thing', () => {
    const live = liveRecords(bmsDropped);
    assert.equal(first(live, 'V') ?? first(live, 'bv'), 26.48);       // not this morning's 27.9
    assert.equal(first(live, 'SOC') ?? first(live, 'bs'), null);      // the percentage went with the BMS
    assert.equal(first(live, 'BT') ?? first(live, 'bT'), null);
    assert.deepEqual(goneDevices(bmsDropped).map(g => [g.device, g.replaced, g.hours_behind]), [['Battery Monitor', false, 4.4]]);
    assert.equal(misreadSolar(bmsDropped), null);
});

test('a Cerbo that has gone silent altogether keeps its last readings', () => {
    const silent = replacedCharger.filter(r => r.instance !== 279).map(r => ({ ...r, timestamp: r.timestamp - 40 * DAY }));
    assert.equal(liveRecords(silent).length, silent.length);
    assert.deepEqual(goneDevices(silent), []);
});

test('alarm reasons and settings are sent when they change: their age does not count against them', () => {
    const recs = [rec('Battery Monitor', 512, 'V', 26.3, MIN), rec('Battery Monitor', 512, 'AR', 'Low voltage', 9 * HOUR), rec('Battery Monitor', 512, 'TTG', 0, 9 * HOUR)];
    const live = liveRecords(recs);
    assert.equal(first(live, 'AR'), 'Low voltage');
    assert.equal(first(live, 'TTG'), null);                           // a measured value that stopped being refreshed
});

test('nothing to judge by, nothing dropped', () => {
    assert.deepEqual(liveRecords([]), []);
    const untimed = [{ Device: 'Battery Monitor', instance: 1, code: 'V', rawValue: 26 }];
    assert.deepEqual(liveRecords(untimed), untimed);
    assert.deepEqual(goneDevices(untimed), []);
});
