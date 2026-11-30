// Odoo vs OMNI: the differences a person is asked to settle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareFleet, normalizeCompanyName } from './odooCompare.js';

const MODEL = [3, 'BigView/BV1305'];
const LEASED = [9, 'Deployed [ Leased ]'];
const STANDBY = [8, 'Stand by for Deployment'];
const SOLD = [10, 'Sold [ Not Leased ]'];
const BUILD = [3, 'Next to Build'];

let nextId = 100;
const vehicle = (plate, state, over = {}) => ({ id: nextId++, license_plate: plate, model_id: MODEL, state_id: state, driver_id: false, vin_sn: false, location: false, ...over });
const row = (unit, over = {}) => ({ key: `n${unit}`, unit, trailer_id: 1, placement: 'customer_site', rental: null, site: { id: 5, name: 'Centennial, Colorado' }, customer: null, vin: null, ...over });
const onRent = (unit, over = {}) => row(unit, { placement: 'on_rent', rental: { status: 'billing' }, ...over });
const types = (r) => r.differences.filter(d => !d.aside).map(d => `${d.type}:${d.unit}`).sort();

const PARTNERS = [
    { id: 40, name: 'Crossland Construction Company, Inc.', is_company: true, commercial_partner_id: [40, 'Crossland Construction Company, Inc.'] },
    { id: 41, name: 'Tyler Loftin', is_company: false, commercial_partner_id: [42, 'Koch Security'] },
    { id: 42, name: 'Koch Security', is_company: true, commercial_partner_id: [42, 'Koch Security'] },
];

test('two fleets that agree produce no differences', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-504', LEASED), vehicle('24-517', STANDBY)],
        rows: [onRent('Trailer 504'), row('trailer 517', { placement: 'yard' })],
    });
    assert.deepEqual(types(r), []);
    assert.equal(r.summary.matched, 2);
    assert.equal(r.summary.total, 0);
});

test('leased in Odoo with no rental in OMNI is a possible unbilled trailer', () => {
    const r = compareFleet({ vehicles: [vehicle('25-610', LEASED)], rows: [row('Trailer 610')] });
    assert.deepEqual(types(r), ['leased_no_rental:610']);
    assert.equal(r.differences[0].omni.site.name, 'Centennial, Colorado');
});

test('on rent in OMNI but stand-by or sold in Odoo is flagged, never closed', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-517', STANDBY), vehicle('24-531', SOLD)],
        rows: [onRent('Trailer 517'), onRent('Trailer 531')],
    });
    assert.deepEqual(types(r), ['rental_not_leased:517', 'rental_not_leased:531']);
});

test('a reservation, or a rental waiting for pickup, does not contradict stand-by in Odoo', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-517', STANDBY), vehicle('24-518', STANDBY)],
        rows: [onRent('Trailer 517', { rental: { status: 'reserved' } }), onRent('Trailer 518', { rental: { status: 'awaiting_pickup' } })],
    });
    assert.deepEqual(types(r), []);
});

test('a trailer on demo or with an unknown status is not judged', () => {
    const r = compareFleet({ vehicles: [vehicle('24-521', [7, 'On Demo'])], rows: [row('Trailer 521')] });
    assert.deepEqual(types(r), []);
});

test('an Odoo trailer missing from OMNI is listed, unless it is still being built or was sold', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-538', LEASED), vehicle('25-5035', BUILD), vehicle('25-646', SOLD), vehicle('25-609', [6, 'Unscheduled Maintenance'])],
        rows: [],
    });
    assert.deepEqual(types(r), ['in_odoo_not_registered:538', 'in_odoo_not_registered:609']);
    assert.equal(r.summary.not_yet_built, 1);
    assert.equal(r.summary.sold_unregistered, 1);
});

test('OMNI units Odoo never had are set aside when they are hubs, test rigs or shop units', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-504', LEASED), vehicle('24-505', LEASED), vehicle('24-506', LEASED)],
        rows: [onRent('Trailer 504'), onRent('Trailer 505'), onRent('Trailer 506'),
            row('Trailer 5003'), row('BVM-100'), row('Trailer 618-BAD', { placement: 'shop' }), row('Trailer 501N')],
    });
    const mine = r.differences.filter(d => d.type === 'registered_not_in_odoo');
    assert.deepEqual(mine.filter(d => !d.aside).map(d => d.unit), ['5003']);
    assert.deepEqual(mine.filter(d => d.aside).map(d => d.unit).sort(), ['501n', '618-bad', 'bvm-100']);
    assert.equal(r.summary.counts.registered_not_in_odoo, 1);
    assert.equal(r.summary.aside, 3);
});

test('units that are not plain numbers are compared normally when Odoo names its trailers that way too', () => {
    const r = compareFleet({
        vehicles: [vehicle('25-BV-101', LEASED)],
        rows: [onRent('BV-101'), row('BV-122', { placement: 'yard' })],
    });
    assert.deepEqual(types(r), ['registered_not_in_odoo:bv-122']);
});

test('a plate with a note still matches its trailer', () => {
    const r = compareFleet({ vehicles: [vehicle('24-509 (Loud Speaker)', LEASED)], rows: [onRent('Trailer 509')] });
    assert.deepEqual(types(r), []);
    assert.equal(r.summary.matched, 1);
});

test('a plate that cannot be read is reported and matched to nothing', () => {
    const r = compareFleet({ vehicles: [vehicle('TBD', LEASED)], rows: [onRent('Trailer 504')] });
    assert.deepEqual(types(r), ['registered_not_in_odoo:504', 'unparseable_plate:TBD']);
});

test('two Odoo vehicles with the same unit are both reported and neither is used', () => {
    const r = compareFleet({ vehicles: [vehicle('24-504', LEASED), vehicle('25-504', STANDBY)], rows: [row('Trailer 504')] });
    assert.deepEqual(types(r), ['duplicate_plate:504', 'duplicate_plate:504']);
    assert.equal(r.summary.matched, 0);
});

test('the customer is the company, even when Odoo names a person as the driver', () => {
    const r = compareFleet({
        vehicles: [vehicle('23-501', LEASED, { driver_id: [41, 'Koch Security, Tyler Loftin'] })],
        rows: [onRent('Trailer 501')],
        partners: PARTNERS,
    });
    assert.deepEqual(types(r), ['customer_missing:501']);
    assert.equal(r.differences[0].odoo.customer, 'Koch Security');
    assert.equal(r.differences[0].odoo.customer_id, 42);
});

test('the same company written two ways is not a difference', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-504', LEASED, { driver_id: [40, 'Crossland Construction Company, Inc.'] })],
        rows: [onRent('Trailer 504', { customer: { id: 1, name: 'CROSSLAND CONSTRUCTION COMPANY INC' } })],
        partners: PARTNERS,
    });
    assert.deepEqual(types(r), []);
});

test('a different company in each system is a difference', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-504', LEASED, { driver_id: [40, 'Crossland Construction Company, Inc.'] })],
        rows: [onRent('Trailer 504', { customer: { id: 2, name: 'Koch Security' } })],
        partners: PARTNERS,
    });
    assert.deepEqual(types(r), ['customer_differs:504']);
});

test('a customer left on a stand-by trailer in Odoo is not pushed onto OMNI', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-517', STANDBY, { driver_id: [40, 'Crossland Construction Company, Inc.'] })],
        rows: [row('Trailer 517', { placement: 'yard' })],
        partners: PARTNERS,
    });
    assert.deepEqual(types(r), []);
});

test('VINs are compared ignoring case and spacing, and only when both exist', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-504', LEASED, { vin_sn: 'h0rtjdn1-ab 123' }), vehicle('24-505', LEASED, { vin_sn: 'AAA111' }), vehicle('24-506', LEASED, { vin_sn: 'ZZZ999' })],
        rows: [onRent('Trailer 504', { vin: 'H0RTJDN1AB123' }), onRent('Trailer 505', { vin: 'BBB222' }), onRent('Trailer 506')],
    });
    assert.deepEqual(types(r), ['vin_mismatch:505']);
});

test('trucks and other vehicles in Odoo are ignored', () => {
    const r = compareFleet({ vehicles: [{ id: 1, license_plate: 'KS-TRUCK', model_id: [9, 'Ford/F-150'], state_id: [11, 'Company Vehicles'] }], rows: [] });
    assert.equal(r.summary.odoo_trailers, 0);
    assert.deepEqual(types(r), []);
});

test('a trailer Odoo places in another state from its OMNI site is a difference', () => {
    const r = compareFleet({
        vehicles: [vehicle('25-632', LEASED, { location: '1861 W Casino Dr, Laughlin, NV 89029' }), vehicle('24-510', LEASED, { location: 'Englewood, CO 80112' }), vehicle('24-508', LEASED, { location: 'WSU Wilks Stadium' })],
        rows: [onRent('Trailer 632', { site: { id: 88, name: 'Andover, Kansas' } }), onRent('Trailer 510'), onRent('Trailer 508', { site: { id: 14, name: 'Wichita, Kansas #14' } })],
    });
    assert.deepEqual(types(r), ['location_differs:632']);
});

test('differences come back with the costly ones first', () => {
    const r = compareFleet({
        vehicles: [vehicle('24-504', LEASED, { driver_id: [40, 'Crossland Construction Company, Inc.'] }), vehicle('24-510', LEASED), vehicle('24-517', STANDBY)],
        rows: [onRent('Trailer 504'), row('Trailer 510'), onRent('Trailer 517')],
        partners: PARTNERS,
    });
    assert.deepEqual(r.differences.map(d => d.type), ['leased_no_rental', 'rental_not_leased', 'customer_missing']);
});

test('the summary counts Odoo trailers by status', () => {
    const r = compareFleet({ vehicles: [vehicle('24-504', LEASED), vehicle('24-505', LEASED), vehicle('24-517', STANDBY)], rows: [] });
    assert.deepEqual(r.summary.by_state, [{ label: 'Deployed (Leased)', count: 2 }, { label: 'Stand by for Deployment', count: 1 }]);
});

test('company names ignore case, punctuation and legal suffixes', () => {
    assert.equal(normalizeCompanyName('UTILITY MAINTENANCE CONTRACTORS, L.L.C.'), 'utility maintenance contractors');
    assert.equal(normalizeCompanyName('Piping & Equipment Company, Inc.'), 'piping and equipment');
    assert.equal(normalizeCompanyName('The Law Company, Inc.'), 'the law');
});
