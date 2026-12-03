// Where a trailer is, in words.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('../db.js', { namedExports: { getPlace: async () => null, savePlace: async () => { }, getTrailers: async () => [], getTrailerAssignments: async () => [], getJobSites: async () => [], getRentals: async () => [], getRentalCountsByTrailer: async () => new Map() } });
const { placeKey, readPlace, trailerLocation, parseCoords, fixTime } = await import('./place.js');
const { gpsCache } = await import('../state.js');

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

test('an offline router\'s position is from when it was last online, not from when it was read', () => {
    const now = Date.UTC(2026, 11, 3, 18, 0);
    assert.equal(fixTime({ status: 'online', last_online: '2026-12-03T17:58:00' }, now), now);
    // Trailer 501's router: InControl still gives its position, 315 days after it went quiet
    assert.equal(fixTime({ status: 'offline', last_online: '2026-01-22 14:05:00' }, now), Date.UTC(2026, 0, 22, 14, 5));
    assert.equal(fixTime({ status: 'offline' }, now), null);
    assert.equal(fixTime(null, now), null);
});

test('how current a position is, and whose it is', async () => {
    const row = { unit: 'Trailer 541', site_id: 541, site_ids: [541, -41], latitude: 37.70985, longitude: -97.3905, position: { source: 'router' }, online: true };
    // read from an online router a minute ago: current, and not for a person to overrule
    gpsCache.set(-41, { latitude: 37.70985, longitude: -97.3905, updatedAt: Date.now(), fixAt: Date.now() - 60000 });
    let loc = await trailerLocation(row);
    assert.deepEqual([loc.source, loc.live, loc.can_set], ['router', true, false]);
    // the router is offline: InControl still gives the position, as of six hours ago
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
