// Customers from Odoo: companies, contacts, trailer links and site customers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCustomers, planTrailerLinks, planSiteCustomers, pairTrailers, stateInText, stateAbbr, locationCheck } from './odooCustomers.js';

const MODEL = [3, 'BigView/BV1305'];
const LEASED = [9, 'Deployed [ Leased ]'];
const STANDBY = [8, 'Stand by for Deployment'];
let nextId = 500;
const vehicle = (plate, over = {}) => ({ id: nextId++, license_plate: plate, model_id: MODEL, state_id: LEASED, driver_id: false, vin_sn: false, location: false, ...over });
const row = (unit, over = {}) => ({ key: `n${unit}`, unit, trailer_id: Number(String(unit).replace(/\D/g, '')) || 1, odoo_vehicle_id: null, vin: null, site: null, customer: null, rental: null, ...over });

const GARRETT = { id: 40, name: 'The Garrett Companies, LLC', is_company: true, commercial_partner_id: [40, 'The Garrett Companies, LLC'], street: '1051 Greenwood Springs Blvd', city: 'Greenwood', state_id: [20, 'Indiana (US)'], zip: '46143', email: false, phone: false };
const KOCH = { id: 42, name: 'Koch security', is_company: true, commercial_partner_id: [42, 'Koch security'], street: false, city: 'Wichita', state_id: [16, 'Kansas (US)'], zip: false };
const TYLER = { id: 41, name: 'Tyler Loftin', is_company: false, commercial_partner_id: [42, 'Koch security'], function: 'Security Manager', email: 'TLoftin@koch.example', phone: '316-555-0100' };
const CROSS = { id: 44, name: 'CROSSLAND CONSTRUCTION COMPANY, INC.', is_company: true, commercial_partner_id: [44, 'CROSSLAND CONSTRUCTION COMPANY, INC.'], street: false, city: 'Columbus', state_id: [16, 'Kansas (US)'], zip: false };
const HOPE = { id: 90, name: 'Hope Church', is_company: true, commercial_partner_id: [90, 'Hope Church'] };
const PARTNERS = [GARRETT, KOCH, TYLER, CROSS, HOPE];

test('customers are the companies behind leased trailers and rental subscriptions, nobody else', () => {
    const p = planCustomers({
        partners: PARTNERS,
        vehicles: [vehicle('24-510', { driver_id: [40, GARRETT.name] }), vehicle('23-501', { driver_id: [41, 'Koch security, Tyler Loftin'] }), vehicle('24-517', { state_id: STANDBY, driver_id: [90, 'Hope Church'] })],
        orders: [{ id: 1, partner_id: [44, CROSS.name] }],
    });
    assert.deepEqual(p.companies.map(c => [c.action, c.fields.name]), [
        ['create', 'CROSSLAND CONSTRUCTION COMPANY, INC.'], ['create', 'Koch security'], ['create', 'The Garrett Companies, LLC'],
    ]);
    assert.equal(p.summary.customers, 3);
    const garrett = p.companies.find(c => c.partner_id === 40);
    assert.deepEqual(garrett.fields, { name: 'The Garrett Companies, LLC', address: '1051 Greenwood Springs Blvd', city: 'Greenwood', state: 'IN', zip: '46143' });
});

test('the person Odoo names on a vehicle becomes a contact of their company', () => {
    const p = planCustomers({ partners: PARTNERS, vehicles: [vehicle('23-501', { driver_id: [41, 'Koch security, Tyler Loftin'] })] });
    assert.deepEqual(p.contacts, [{ action: 'create', partner_id: 41, company_partner_id: 42, contact_id: null, fields: { name: 'Tyler Loftin', title: 'Security Manager', phone: '316-555-0100', email: 'tloftin@koch.example' } }]);
});

test('a stand-alone contact typed as "Company, Person" is filed under that company', () => {
    const bill = { id: 3991, name: 'CROSSLAND CONSTRUCTION COMPANY, INC., Bill Misenhimer', is_company: false, parent_id: false, commercial_partner_id: [3991, 'CROSSLAND CONSTRUCTION COMPANY, INC., Bill Misenhimer'], email: 'bill@crossland.example', phone: false };
    const vehicles = [vehicle('25-539', { driver_id: [3991, bill.name] })];
    const p = planCustomers({ partners: [...PARTNERS, bill], vehicles });
    assert.deepEqual(p.companies.map(c => c.fields.name), ['CROSSLAND CONSTRUCTION COMPANY, INC.']);
    assert.deepEqual(p.contacts.map(c => [c.fields.name, c.company_partner_id]), [['Bill Misenhimer', 44]]);
    const site = planSiteCustomers({ rows: [row('Trailer 539', { site: { id: 17, name: 'Centennial, Colorado' } })], vehicles, partners: [...PARTNERS, bill], sites: [{ id: 17, name: 'Centennial, Colorado', is_headquarters: false, company_id: null }] });
    assert.equal(site.assign[0].name, 'CROSSLAND CONSTRUCTION COMPANY, INC.');
    // A stand-alone person whose name merely contains a comma stays who they are
    const solo = { id: 77, name: 'Smith, John', is_company: false, parent_id: false, commercial_partner_id: [77, 'Smith, John'] };
    assert.deepEqual(planCustomers({ partners: [...PARTNERS, solo], vehicles: [vehicle('25-540', { driver_id: [77, 'Smith, John'] })] }).companies.map(c => c.fields.name), ['Smith, John']);
});

test('an existing OMNI company with the same name, written differently, is linked rather than duplicated', () => {
    const p = planCustomers({
        partners: PARTNERS, orders: [{ id: 1, partner_id: [44, CROSS.name] }],
        companies: [{ id: 7, name: 'Crossland Construction Company Inc', address: null, city: 'Columbus', state: 'KS', zip: null, odoo_partner_id: null }],
    });
    assert.equal(p.companies.length, 1);
    assert.equal(p.companies[0].action, 'link');
    assert.equal(p.companies[0].company_id, 7);
    assert.deepEqual(p.companies[0].fields, { name: 'CROSSLAND CONSTRUCTION COMPANY, INC.' });
});

test('a linked company follows Odoo when its details change, and is left alone when they have not', () => {
    const linked = { id: 7, name: 'Koch security', address: null, city: 'Wichita', state: 'KS', zip: null, odoo_partner_id: 42 };
    const same = planCustomers({ partners: PARTNERS, vehicles: [vehicle('23-501', { driver_id: [42, 'Koch security'] })], companies: [linked] });
    assert.equal(same.companies[0].action, 'none');
    const moved = planCustomers({ partners: [{ ...KOCH, city: 'Derby', street: '5 Main' }], vehicles: [vehicle('23-501', { driver_id: [42, 'Koch security'] })], companies: [linked] });
    assert.equal(moved.companies[0].action, 'update');
    assert.deepEqual(moved.companies[0].fields, { address: '5 Main', city: 'Derby' });
});

test('two Odoo companies with one name do not collide in OMNI', () => {
    const twin = { ...KOCH, id: 43, commercial_partner_id: [43, 'Koch security'], city: 'Tulsa' };
    const p = planCustomers({ partners: [KOCH, twin], vehicles: [vehicle('23-501', { driver_id: [42, 'Koch security'] }), vehicle('23-502', { driver_id: [43, 'Koch security'] })] });
    assert.deepEqual(p.companies.map(c => c.fields.name).sort(), ['Koch security', 'Koch security (Tulsa)']);
});

test('a linked company is never renamed onto another company\'s name', () => {
    const p = planCustomers({
        partners: [{ ...KOCH, name: 'Acme' }], vehicles: [vehicle('23-501', { driver_id: [42, 'Acme'] })],
        companies: [{ id: 7, name: 'Koch security', city: 'Wichita', state: 'KS', odoo_partner_id: 42 }, { id: 8, name: 'Acme', odoo_partner_id: null }],
    });
    assert.equal(p.companies[0].fields.name, undefined);
});

test('an existing contact is linked by email, then kept in step', () => {
    const companies = [{ id: 7, name: 'Koch security', city: 'Wichita', state: 'KS', odoo_partner_id: 42 }];
    const vehicles = [vehicle('23-501', { driver_id: [41, 'Koch security, Tyler Loftin'] })];
    const first = planCustomers({ partners: PARTNERS, vehicles, companies, contacts: [{ id: 3, company_id: 7, name: 'T. Loftin', email: 'tloftin@koch.example', title: null, phone: null, odoo_partner_id: null }] });
    assert.equal(first.contacts[0].action, 'link');
    assert.equal(first.contacts[0].contact_id, 3);
    assert.deepEqual(first.contacts[0].fields, { name: 'Tyler Loftin', title: 'Security Manager', phone: '316-555-0100' });
    const later = planCustomers({ partners: PARTNERS, vehicles, companies, contacts: [{ id: 3, company_id: 7, name: 'Tyler Loftin', email: 'tloftin@koch.example', title: 'Security Manager', phone: '316-555-0100', odoo_partner_id: 41 }] });
    assert.equal(later.contacts[0].action, 'none');
});

test('a second run after everything is applied plans nothing', () => {
    const p = planCustomers({
        partners: PARTNERS, vehicles: [vehicle('24-510', { driver_id: [40, GARRETT.name] })],
        companies: [{ id: 9, name: GARRETT.name, address: GARRETT.street, city: 'Greenwood', state: 'IN', zip: '46143', odoo_partner_id: 40 }],
    });
    assert.deepEqual(p.companies.map(c => c.action), ['none']);
    assert.equal(p.summary.companies_create + p.summary.companies_update + p.summary.companies_link, 0);
});

test('a trailer is tied to its Odoo vehicle and takes Odoo\'s VIN only when it has none', () => {
    const vehicles = [vehicle('24-504', { vin_sn: 'H0RT504' }), vehicle('24-505', { vin_sn: 'H0RT505' }), vehicle('24-506')];
    const rows = [row('Trailer 504'), row('Trailer 505', { vin: 'MINE505' }), row('Trailer 506', { odoo_vehicle_id: vehicles[2].id })];
    assert.deepEqual(planTrailerLinks({ rows, vehicles }), [
        { unit: '504', trailer_id: 504, vehicle_id: vehicles[0].id, link: true, vin: 'H0RT504' },
        { unit: '505', trailer_id: 505, vehicle_id: vehicles[1].id, link: true, vin: null },
    ]);
});

test('ambiguous units and unregistered trailers are not linked', () => {
    const vehicles = [vehicle('24-504'), vehicle('25-504'), vehicle('24-510')];
    const rows = [row('Trailer 504'), row('Trailer 510', { trailer_id: null })];
    assert.deepEqual(planTrailerLinks({ rows, vehicles }), []);
    assert.equal(pairTrailers({ rows, vehicles }).length, 1);
});

const SITES = [
    { id: 17, name: 'Centennial, Colorado', address: 'East Easter Avenue, Centennial, Colorado, 80114', is_headquarters: false, company_id: null },
    { id: 88, name: 'Andover, Kansas', address: null, is_headquarters: false, company_id: null },
    { id: 4, name: 'Wichita, Kansas #5', address: null, is_headquarters: false, company_id: 3 },
    { id: 1, name: 'HQ', address: 'Andover, KS', is_headquarters: true, company_id: null },
];
const at = (id) => ({ id, name: SITES.find(s => s.id === id).name });

test('a site with no customer takes the one all its leased trailers agree on', () => {
    const vehicles = [vehicle('24-510', { driver_id: [40, GARRETT.name], location: '8600 S Valley Hwy, Englewood, CO 80112' }), vehicle('24-512', { driver_id: [40, GARRETT.name], location: 'Havanah' })];
    const p = planSiteCustomers({ rows: [row('Trailer 510', { site: at(17) }), row('Trailer 512', { site: at(17) })], vehicles, partners: PARTNERS, sites: SITES });
    assert.deepEqual(p.assign, [{ site_id: 17, site_name: 'Centennial, Colorado', partner_id: 40, name: GARRETT.name, units: ['Trailer 510', 'Trailer 512'] }]);
    assert.deepEqual(p.conflicts, []);
});

test('a site whose trailers belong to different customers is left for a person', () => {
    const vehicles = [vehicle('24-510', { driver_id: [40, GARRETT.name] }), vehicle('24-512', { driver_id: [42, 'Koch security'] }), vehicle('24-515', { driver_id: [40, GARRETT.name] })];
    const p = planSiteCustomers({ rows: [row('Trailer 510', { site: at(88) }), row('Trailer 512', { site: at(88) }), row('Trailer 515', { site: at(88) })], vehicles, partners: PARTNERS, sites: SITES });
    assert.deepEqual(p.assign, []);
    assert.deepEqual(p.conflicts[0].options.map(o => [o.name, o.units.length]), [[GARRETT.name, 2], ['Koch security', 1]]);
});

test('a trailer Odoo places in another state does not vote for the site it is on', () => {
    const vehicles = [vehicle('25-632', { driver_id: [40, GARRETT.name], location: '1861 W Casino Dr, Laughlin, NV 89029' })];
    const p = planSiteCustomers({ rows: [row('Trailer 632', { site: at(88) })], vehicles, partners: PARTNERS, sites: SITES });
    assert.deepEqual(p.assign, []);
    assert.deepEqual(p.misplaced.map(m => [m.unit, m.site_name, m.odoo_location]), [['Trailer 632', 'Andover, Kansas', '1861 W Casino Dr, Laughlin, NV 89029']]);
});

test('a customer someone set on a site is never overwritten, and HQ and stand-by trailers do not vote', () => {
    const vehicles = [vehicle('24-510', { driver_id: [40, GARRETT.name] }), vehicle('24-511', { driver_id: [40, GARRETT.name] }), vehicle('24-517', { state_id: STANDBY, driver_id: [40, GARRETT.name] })];
    const p = planSiteCustomers({ rows: [row('Trailer 510', { site: at(4) }), row('Trailer 511', { site: at(1) }), row('Trailer 517', { site: at(17) })], vehicles, partners: PARTNERS, sites: SITES });
    assert.deepEqual(p.assign, []);
    assert.deepEqual(p.conflicts, []);
});

test('states are read from free text only when the text clearly names one', () => {
    assert.equal(stateInText('17101 S Hedge Ln, Olathe, KS 66062'), 'KS');
    assert.equal(stateInText('Longmont II Longmont Co'), 'CO');
    assert.equal(stateInText('Kansas City, Missouri #2'), 'MO');
    assert.equal(stateInText('291 Wheeling Park Dr, Wheeling, WV 26003'), 'WV');
    assert.equal(stateInText('West Virginia plant'), 'WV');
    assert.equal(stateInText('1200 Washington Ave, Wichita KS'), 'KS');
    assert.equal(stateInText('park in rear or call me'), null);
    assert.equal(stateInText('WSU Wilks Stadium'), null);
    assert.equal(stateInText('37.755, -97.226'), null);
});

test('a location agrees, differs, or cannot be judged', () => {
    assert.equal(locationCheck('Charleston, SC', { name: 'Pooler, Georgia' }), 'differ');
    assert.equal(locationCheck('8600 S Valley Hwy, Englewood, CO 80112', { name: 'Centennial, Colorado' }), 'agree');
    assert.equal(locationCheck('body shop wichita', { name: 'Wichita, Kansas #5' }), 'agree');
    assert.equal(locationCheck('WSU Wilks Stadium', { name: 'Wichita, Kansas #14' }), 'unknown');
    assert.equal(locationCheck(false, { name: 'Wichita, Kansas #14' }), 'unknown');
    assert.equal(locationCheck('Sells, AZ 85634', { name: 'ABC NEW VLG', address: 'Indian Route 35, Sells, Arizona' }), 'agree');
});

test('Odoo state names become two-letter codes', () => {
    assert.equal(stateAbbr('Kansas (US)'), 'KS');
    assert.equal(stateAbbr('New Mexico (US)'), 'NM');
    assert.equal(stateAbbr('tx'), 'TX');
    assert.equal(stateAbbr(false), null);
});
