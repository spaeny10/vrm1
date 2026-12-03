// InControl's times: no zone on them, and "last online" is not "last heard from".
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { zonedTime, ic2Time, routerOfflineAt } from './ic2Time.js';
import { ic2Clock } from '../state.js';

beforeEach(() => { ic2Clock.offsetMs = null; ic2Clock.tz = null; });

test('a time on a zone\'s clock is the right instant, summer and winter', () => {
    // Central is six hours behind UTC in December, five in July
    assert.equal(zonedTime('2026-12-02T18:00:43', 'America/Chicago'), Date.UTC(2026, 11, 3, 0, 0, 43));
    assert.equal(zonedTime('2026-07-01 10:05:00', 'America/Chicago'), Date.UTC(2026, 6, 1, 15, 5, 0));
    assert.equal(zonedTime('2026-01-27T14:31', 'America/Chicago'), Date.UTC(2026, 0, 27, 20, 31, 0));
    // the night the clocks go back (1 Nov 2026): the hour before and the hour after
    assert.equal(zonedTime('2026-11-01T00:30:00', 'America/Chicago'), Date.UTC(2026, 10, 1, 5, 30));
    assert.equal(zonedTime('2026-11-01T03:30:00', 'America/Chicago'), Date.UTC(2026, 10, 1, 9, 30));
    assert.equal(zonedTime('2026-12-02T18:00:43', 'UTC'), Date.UTC(2026, 11, 2, 18, 0, 43));
    // Arizona keeps no daylight time
    assert.equal(zonedTime('2026-07-01T10:05:00', 'America/Phoenix'), Date.UTC(2026, 6, 1, 17, 5));
    for (const bad of [null, '', 'yesterday', '2026-12-02']) assert.equal(zonedTime(bad, 'America/Chicago'), null);
    assert.equal(zonedTime('2026-12-02T18:00:43', 'Not/AZone'), null);
    assert.equal(zonedTime('2026-12-02T18:00:43', null), null);
});

test('an InControl time is read on the group\'s clock, else by the offset worked out, else not at all', () => {
    const text = '2026-12-02T18:00:43';
    const real = Date.UTC(2026, 11, 3, 0, 0, 43);
    // nothing known about InControl's clock: unknown, not six hours wrong
    assert.equal(ic2Time(text), null);
    // the router names its group's zone
    assert.equal(ic2Time(text, 'America/Chicago'), real);
    // another router did
    ic2Clock.tz = 'America/Chicago';
    assert.equal(ic2Time(text), real);
    // only the offset is known
    ic2Clock.tz = null; ic2Clock.offsetMs = 6 * 3600000;
    assert.equal(ic2Time(text), real);
    assert.equal(ic2Time(text, null, 5 * 3600000), real - 3600000);
    // the zone wins over the offset: a summer time read in winter is still right
    assert.equal(ic2Time('2026-07-01T10:05:00', 'America/Chicago'), Date.UTC(2026, 6, 1, 15, 5));
    // a time that carries its own zone, and a number
    assert.equal(ic2Time('2026-12-03T00:00:43Z', 'America/Chicago'), real);
    assert.equal(ic2Time(1796256043), 1796256043000);
    assert.equal(ic2Time(null, 'America/Chicago'), null);
    assert.equal(ic2Time('', 'America/Chicago'), null);
});

test('an offline router was last heard from when it went offline, not when it last came online', () => {
    // Trailer 558, as production gave it: came online at 10:17, went off at 18:00, Central
    const r558 = { online: false, last_online: '2026-12-02T10:17:07', offline_at: '2026-12-02T18:00:43', timezone: 'America/Chicago' };
    assert.equal(routerOfflineAt(r558), Date.UTC(2026, 11, 3, 0, 0, 43));
    // no offline time given: it was heard from at least when it came online
    assert.equal(routerOfflineAt({ ...r558, offline_at: null }), Date.UTC(2026, 11, 2, 16, 17, 7));
    // came online after the offline time InControl still holds: the later of the two
    assert.equal(routerOfflineAt({ ...r558, last_online: '2026-12-02T19:30:00' }), Date.UTC(2026, 11, 3, 1, 30, 0));
    // an online router has no offline time, whatever is left in the fields (Trailer 5016: online since 19 Nov)
    assert.equal(routerOfflineAt({ online: true, last_online: '2026-11-19T15:06:05', offline_at: '2026-11-19T15:01:00', timezone: 'America/Chicago' }), null);
    // InControl's clock not known: unknown
    assert.equal(routerOfflineAt({ online: false, last_online: '2026-12-02T10:17:07', offline_at: '2026-12-02T18:00:43' }), null);
    assert.equal(routerOfflineAt({ online: false }), null);
    assert.equal(routerOfflineAt(null), null);
});
