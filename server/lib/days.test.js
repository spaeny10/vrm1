// The fleet's day runs midnight to midnight Central, not on UTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOf, addDays, daysAgo, dayStart, FLEET_TZ } from './days.js';

test('the fleet is on Central time unless told otherwise', () => {
    assert.equal(FLEET_TZ, 'America/Chicago');
});

test('an evening in Kansas is still the same day, though UTC has moved on', () => {
    assert.equal(dayOf(Date.parse('2026-12-01T02:52:00Z')), '2026-11-30');      // 8:52 pm Central, Nov 30
    assert.equal(dayOf(Date.parse('2026-12-01T05:59:59Z')), '2026-11-30');
    assert.equal(dayOf(Date.parse('2026-12-01T06:00:00Z')), '2026-12-01');      // midnight
    assert.equal(dayOf(Date.parse('2026-07-04T04:59:00Z')), '2026-07-03');      // summer: five hours behind
    assert.equal(dayOf(Date.parse('2026-07-04T05:00:00Z')), '2026-07-04');
});

test('a day begins at midnight there, winter and summer, and across the clock change', () => {
    assert.equal(dayStart('2026-12-01'), Date.parse('2026-12-01T06:00:00Z'));
    assert.equal(dayStart('2026-07-04'), Date.parse('2026-07-04T05:00:00Z'));
    // Clocks go back on 1 November 2026: that day is 25 hours long
    assert.equal(dayStart('2026-11-01'), Date.parse('2026-11-01T05:00:00Z'));
    assert.equal(dayStart('2026-11-02') - dayStart('2026-11-01'), 25 * 3600000);
    // and forward on 8 March: 23 hours
    assert.equal(dayStart('2026-03-09') - dayStart('2026-03-08'), 23 * 3600000);
    for (const d of ['2026-03-08', '2026-06-15', '2026-11-01', '2026-12-31']) assert.equal(dayOf(dayStart(d)), d);
});

test('dates are counted on the calendar, not in 24-hour steps', () => {
    assert.equal(addDays('2026-12-01', -1), '2026-11-30');
    assert.equal(addDays('2026-02-28', 1), '2026-03-01');
    assert.equal(addDays('2026-11-01', 1), '2026-11-02');
    assert.equal(daysAgo(1, Date.parse('2026-12-01T02:52:00Z')), '2026-11-29');
    assert.equal(daysAgo(14, Date.parse('2026-12-01T12:00:00Z')), '2026-11-17');
});
