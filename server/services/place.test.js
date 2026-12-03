// Where a trailer is, in words.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('../db.js', { namedExports: { getPlace: async () => null, savePlace: async () => { }, getTrailers: async () => [], getTrailerAssignments: async () => [], getJobSites: async () => [], getRentals: async () => [], getRentalCountsByTrailer: async () => new Map() } });
const { placeKey, readPlace, trailerLocation, parseCoords, fixTime, ic2ClockOffset, gpsEntry, settleFixTimes } = await import('./place.js');
const { gpsCache, ic2Clock } = await import('../state.js');

test('a spot is the position to about 100 m', () => {
    assert.equal(placeKey(33.48531, -111.71618), '33.485,-111.716');
    assert.equal(placeKey('33.4853', '-111.7162'), '33.485,-111.716');
    assert.notEqual(placeKey(33.485, -111.716), placeKey(33.487, -111.716));
});

test('Nominatim\'s answer becomes town, two-letter state and a street line', () => {
    // Trailer 5016, Mesa
    const p = readPlace({ address: { road: 'East Star Valley Street', city: 'Mesa', county: 'Maricopa County', state: 'Arizona', 'ISO3166-2-lvl4': 'US-AZ', postcode: '85215', country_code: 'us' } });
    assert.deepEqual([p.city, p.state, p.label, p.address], ['Mesa', 'AZ', 'Mesa, AZ', 'East Star Valley Street, Mesa, AZ 85215']);
    // out in the county: no town, so the county stands in
    assert.equal(readPlace({ address: { road: 'Indian Route 35', county: 'Pima County', state: 'Arizona', 'ISO3166-2-lvl4': 'US-AZ' } }).label, 'Pima County, AZ');
    // a small place, with a house number
    assert.equal(readPlace({ address: { house_number: '829', road: 'Bastrop Highway', town: 'Austin', state: 'Texas', 'ISO3166-2-lvl4': 'US-TX', postcode: '78742' } }).address, '829 Bastrop Highway, Austin, TX 78742');
    // no state code: the name as given
    assert.equal(readPlace({ address: { village: 'Navajo', state: 'New Mexico' } }).label, 'Navajo, New Mexico');
    assert.equal(readPlace({ error: 'Unable to geocode' }), null);
    assert.equal(readPlace({ address: {} }), null);
    assert.equal(readPlace(null), null);
});

test('a trailer with no position has none to show, and a person may enter one', async () => {
    // nothing to keep a position against
    assert.deepEqual(await trailerLocation({ unit: 'Trailer 507', latitude: null, longitude: null }), { latitude: null, longitude: null, can_set: false, router_online: false });
    assert.deepEqual(await trailerLocation(null), { latitude: null, longitude: null, can_set: false });
    // Trailer 618: a Cerbo, and no router position
    assert.deepEqual(await trailerLocation({ unit: 'Trailer 618', site_id: 1004614, site_ids: [1004614], latitude: null, longitude: null }), { latitude: null, longitude: null, can_set: true, router_online: false });
});

test('InControl\'s clock is read off the routers that are online', () => {
    // 3 Dec 2026, 15:15 UTC, which is 09:15 in InControl's clock (U.S. Central)
    const now = Date.UTC(2026, 11, 3, 15, 15, 30);
    const SIX = 6 * 3600000;
    // as production gave them: Trailers 5016, 541, 507 and others, minutes old
    const stamps = ['2026-12-03T08:56:34', '2026-12-03T09:11:38', '2026-12-03T09:14:40', '2026-12-03T09:02:10', '2026-12-03T09:13:05', '2026-12-03T09:09:59'];
    assert.equal(ic2ClockOffset(stamps, now), SIX);
    // a router that is online but has had no fix since yesterday does not drag it
    assert.equal(ic2ClockOffset([...stamps, '2026-12-02T11:00:00', null, 'garbage'], now), SIX);
    // one router with a fast clock does not pull it either
    assert.equal(ic2ClockOffset([...stamps, '2026-12-03T09:40:00'], now), SIX);
    // summer: five hours
    assert.equal(ic2ClockOffset(['2026-07-01T10:05:00', '2026-07-01T10:11:00', '2026-07-01T10:14:20'], Date.UTC(2026, 6, 1, 15, 15)), 5 * 3600000);
    // already UTC
    assert.equal(ic2ClockOffset(['2026-12-03T15:05:00', '2026-12-03T15:11:00', '2026-12-03T15:14:20'], now), 0);
    // too few to tell
    assert.equal(ic2ClockOffset(['2026-12-03T09:14:40', '2026-12-03T09:11:38'], now), null);
    assert.equal(ic2ClockOffset([], now), null);
});

test('a position is dated from when the router took it, not from when it was read', () => {
    const now = Date.UTC(2026, 11, 3, 15, 15, 30);
    const SIX = 6 * 3600000;
    // Trailer 507, online: taken a minute ago
    assert.equal(fixTime({ ts: '2026-12-03T09:14:40' }, { status: 'online' }, SIX, now), Date.UTC(2026, 11, 3, 15, 14, 40));
    // Trailer 501's router: InControl still gives its position from January
    assert.equal(fixTime({ ts: '2026-01-27T14:31:32' }, { status: 'offline' }, SIX, now), Date.UTC(2026, 0, 27, 20, 31, 32));
    // online, but no view of the sky since yesterday: still yesterday's position
    assert.equal(fixTime({ ts: '2026-12-02T11:00:00' }, { status: 'online' }, SIX, now), Date.UTC(2026, 11, 2, 17, 0));
    // never from the future
    assert.equal(fixTime({ ts: '2026-12-03T09:40:00' }, { status: 'online' }, SIX, now), now);
    // the clock is not known yet, or there is no stamp: an online router's is as of the reading, an offline one's has no age
    assert.equal(fixTime({ ts: '2026-12-03T09:14:40' }, { status: 'online' }, null, now), now);
    assert.equal(fixTime({}, { status: 'online' }, SIX, now), now);
    assert.equal(fixTime({ ts: '2026-01-27T14:31:32' }, { status: 'offline' }, null, now), null);
    assert.equal(fixTime(null, null, SIX, now), null);
});

test('positions are dated once every router has been read', () => {
    const now = Date.UTC(2026, 11, 3, 15, 15, 30);
    ic2Clock.offsetMs = null; gpsCache.clear();
    const on = (id, ts) => gpsCache.set(id, gpsEntry({ la: 37.7, lo: -97.4, ts }, { status: 'online' }, now));
    on(1, '2026-12-03T09:14:40'); on(2, '2026-12-03T09:11:38'); on(3, '2026-12-03T08:56:34');
    gpsCache.set(4, gpsEntry({ la: 37.68, lo: -97.03, ts: '2026-01-27T14:31:32' }, { status: 'offline' }, now));
    // before the clock is known: read just now, and no age for the offline one
    assert.deepEqual([gpsCache.get(1).fixAt, gpsCache.get(4).fixAt], [now, null]);
    assert.equal(settleFixTimes(now), 6 * 3600000);
    assert.deepEqual([gpsCache.get(1).fixAt, gpsCache.get(3).fixAt, gpsCache.get(4).fixAt], [Date.UTC(2026, 11, 3, 15, 14, 40), Date.UTC(2026, 11, 3, 14, 56, 34), Date.UTC(2026, 0, 27, 20, 31, 32)]);
    // the next reading is dated at once
    assert.equal(gpsEntry({ la: 1, lo: 1, ts: '2026-12-03T09:00:00' }, { status: 'offline' }, now).fixAt, Date.UTC(2026, 11, 3, 15, 0));
    ic2Clock.offsetMs = null; gpsCache.clear();
});

test('how current a position is, and whose it is', async () => {
    const row = { unit: 'Trailer 541', site_id: 541, site_ids: [541, -41], latitude: 37.70985, longitude: -97.3905, position: { source: 'router' }, online: true };
    // taken by an online router a minute ago: current, and not for a person to overrule
    gpsCache.set(-41, { latitude: 37.70985, longitude: -97.3905, updatedAt: Date.now(), fixAt: Date.now() - 60000 });
    let loc = await trailerLocation(row);
    assert.deepEqual([loc.source, loc.live, loc.can_set], ['router', true, false]);
    // the router is offline: InControl still gives the position it took six hours ago
    const sixHours = Date.now() - 6 * 3600000;
    gpsCache.set(-41, { latitude: 37.70985, longitude: -97.3905, updatedAt: Date.now(), fixAt: sixHours });
    loc = await trailerLocation({ ...row, online: false });
    assert.deepEqual([loc.source, loc.live, loc.fix_at, loc.can_set], ['router', false, sixHours, true]);
    // a person entered where it is now
    const entered = Date.now() - 3600000;
    loc = await trailerLocation({ ...row, online: false, latitude: 39.7392, longitude: -104.9903, position: { source: 'manual', at: entered, by: 'Aaron Stewart', router: { latitude: 37.70985, longitude: -97.3905 } } });
    assert.deepEqual([loc.source, loc.live, loc.fix_at, loc.set_by, loc.can_set], ['manual', false, entered, 'Aaron Stewart', true]);
    assert.deepEqual(loc.router, { latitude: 37.70985, longitude: -97.3905, fix_at: sixHours });
    gpsCache.delete(-41);
});

test('a typed position is read the ways map apps copy it', () => {
    assert.deepEqual(parseCoords('37.67888, -97.02977'), { latitude: 37.67888, longitude: -97.02977 });
    assert.deepEqual(parseCoords(' (37.67888 -97.02977) '), { latitude: 37.67888, longitude: -97.02977 });
    assert.deepEqual(parseCoords('37.67888° N, 97.02977° W'), { latitude: 37.67888, longitude: -97.02977 });
    assert.deepEqual(parseCoords('97.02977 W, 37.67888 N'), { latitude: 37.67888, longitude: -97.02977 });
    // degrees, minutes, seconds
    assert.deepEqual(parseCoords('37°40\'44.0"N 97°01\'47.2"W'), { latitude: 37.678889, longitude: -97.029778 });
    assert.deepEqual(parseCoords('33°29\'07.1"S, 70°39\'00.5"W'), { latitude: -33.485306, longitude: -70.650139 });
    // not a position
    for (const bad of ['', '   ', 'Wichita', '37.67888', '37.6, -97.0, 12', '0, 0', '137.6, -97.0', '37.6, -197.0', '37°70\'N 97°W']) assert.ok(parseCoords(bad).error, bad);
    assert.ok(parseCoords(null).error);
    // the wrong way round is caught when it can be
    assert.match(parseCoords('-97.02977, 37.67888').error, /Latitude comes first/);
});
