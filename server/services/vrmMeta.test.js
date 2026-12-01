// What VRM's installation list says about each Cerbo, and when a Cerbo needs reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readInstallation, shouldRead, offsetAtLongitude, clockProblem } from './vrmMeta.js';

const MIN = 60 * 1000, HOUR = 60 * MIN;
const NOW = Date.parse('2026-12-01T18:00:00Z');

// As VRM returns it (trimmed to what is read)
const site = (over = {}) => ({
    idSite: 1049041, name: 'Trailer 5011', timezone: 'UTC', timezone_offset: 0, last_timestamp: Math.round((NOW - 2 * MIN) / 1000), alarm: true,
    current_alarms: [
        { idAlarm: 1, description: 'Voltage', device: 'Battery Monitor', started: Math.round((NOW - 5 * 24 * HOUR) / 1000), cleared: null },
        { idAlarm: 2, description: 'State of charge', device: 'Battery Monitor', started: Math.round((NOW - HOUR) / 1000), cleared: null },
        { idAlarm: 3, description: 'Voltage', device: 'Solar Charger', started: 1, cleared: 2 },
    ],
    extended: [{ code: 'v', rawValue: 'v3.64' }, { code: 'bv', rawValue: '24.59' }],
    ...over,
});

test('an installation is read into when it last sent data, its clock, its firmware and its alarms', () => {
    const m = readInstallation(site());
    assert.equal(m.site_id, 1049041);
    assert.equal(m.last_data_at, Math.round((NOW - 2 * MIN) / 1000) * 1000);
    assert.equal(m.timezone, 'UTC');
    assert.equal(m.utc_offset_hours, 0);
    assert.equal(m.firmware, 'v3.64');
    assert.deepEqual(m.alarms.map(a => [a.what, a.device, a.on_bms_percentage]), [['Voltage', 'Battery Monitor', false], ['State of charge', 'Battery Monitor', true]]);   // the cleared one is gone
    assert.equal(m.alarms[0].since, Math.round((NOW - 5 * 24 * HOUR) / 1000) * 1000);
});

test('the plain list (no optional fields) still reads, with nothing known', () => {
    const m = readInstallation({ idSite: 7, name: 'Trailer 7' });
    assert.deepEqual(m, { site_id: 7, name: 'Trailer 7', identifier: null, last_data_at: null, timezone: null, utc_offset_hours: null, firmware: null, alarms: [] });
    assert.equal(readInstallation(null), null);
    assert.equal(readInstallation({ name: 'no id' }), null);
    assert.equal(readInstallation(site({ timezone_offset: -21600 })).utc_offset_hours, -6);
});

test('a Cerbo is read when it has sent something since the last read', () => {
    const snap = { vrm_timestamp: NOW - 10 * MIN, timestamp: NOW - 5 * MIN };
    assert.equal(shouldRead(snap, { last_data_at: NOW - 1 * MIN }, NOW), true);
    assert.equal(shouldRead(snap, { last_data_at: NOW - 10 * MIN }, NOW), false);     // the same data VRM gave last time
    assert.equal(shouldRead(snap, { last_data_at: NOW - 3 * 24 * HOUR }, NOW), false);
});

test('everything is read when there is nothing to go by, and at least every six hours', () => {
    assert.equal(shouldRead(undefined, { last_data_at: NOW - 3 * 24 * HOUR }, NOW), true);                     // just started
    assert.equal(shouldRead({ vrm_timestamp: NOW, timestamp: NOW }, null, NOW), true);                          // the list could not be read
    assert.equal(shouldRead({ vrm_timestamp: NOW, timestamp: NOW }, { last_data_at: null }, NOW), true);        // the list says nothing about it
    const silent = { vrm_timestamp: NOW - 40 * 24 * HOUR, timestamp: NOW - 7 * HOUR };
    assert.equal(shouldRead(silent, { last_data_at: NOW - 40 * 24 * HOUR }, NOW), true);
    assert.equal(shouldRead({ ...silent, timestamp: NOW - 5 * HOUR }, { last_data_at: NOW - 40 * 24 * HOUR }, NOW), false);
});

test('where a trailer stands says roughly what its clock should read', () => {
    assert.equal(offsetAtLongitude(-97.3), -6);      // Wichita
    assert.equal(offsetAtLongitude(-104.8), -7);     // Colorado Springs
    assert.equal(offsetAtLongitude(-112.1), -7);     // Phoenix
    assert.equal(offsetAtLongitude(-80.0), -5);      // Charleston
    assert.equal(offsetAtLongitude(null), null);
});

test('a clock hours from where the trailer stands is a problem; the next zone over is not', () => {
    const utc = readInstallation(site());
    const p = clockProblem(utc, -97.3);
    assert.equal(p.hours_off, 6);
    assert.equal(p.detail, "The Cerbo's clock is on UTC (UTC); the trailer is about UTC−6.");
    const chicago = readInstallation(site({ timezone: 'America/Chicago', timezone_offset: -21600 }));
    assert.equal(clockProblem(chicago, -97.3), null);          // right
    assert.equal(clockProblem(chicago, -112.1), null);         // Central time on a trailer in Arizona: an hour out, left alone
    assert.equal(clockProblem(chicago, null), null);           // no position: can't say
    assert.equal(clockProblem(readInstallation({ idSite: 1 }), -97), null);
});
