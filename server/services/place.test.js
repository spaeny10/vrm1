// Where a trailer is, in words.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('../db.js', { namedExports: { getPlace: async () => null, savePlace: async () => { }, getTrailers: async () => [], getTrailerAssignments: async () => [], getJobSites: async () => [], getRentals: async () => [], getRentalCountsByTrailer: async () => new Map() } });
const { placeKey, readPlace, trailerLocation } = await import('./place.js');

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

test('a trailer with no position has none to show', async () => {
    assert.deepEqual(await trailerLocation({ unit: 'Trailer 507', latitude: null, longitude: null }), { latitude: null, longitude: null });
    assert.deepEqual(await trailerLocation(null), { latitude: null, longitude: null });
});
