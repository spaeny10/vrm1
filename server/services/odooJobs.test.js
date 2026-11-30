// Job names: which Odoo job each site is, and which job a request is about.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSubscriptions } from './odooMatch.js';
import { jobName, sameCompany, listJobs, siteJobs, matchRequestToJob } from './odooJobs.js';

const MODEL = [3, 'BigView/BV1305'];
const LEASED = [9, 'Deployed [ Leased ]'];
const RENTAL = [70, 'BV+ TR1305 Rental '];
const PLANS = [{ id: 1, name: 'Monthly Service', billing_period_value: 1, billing_period_unit: 'month' }];
const co = (id, name) => ({ id, name, is_company: true, commercial_partner_id: [id, name] });
const GARRETT = co(40, 'The Garrett Companies, LLC');
const CHEROKEE = co(41, 'Cherokee CRC');
const CONCO = co(42, 'Conco Construction');
const JACO = co(43, 'Jaco');
const JACO_GC = co(44, 'Jaco General Contractor');
const SLAM = co(45, 'Sports Leadership and Management');
const CROSSLAND = co(46, 'CROSSLAND CONSTRUCTION COMPANY, INC.');
const RIDGEMONT = co(47, 'Ridgemont Commercial Construction');
const PARTNERS = [GARRETT, CHEROKEE, CONCO, JACO, JACO_GC, SLAM, CROSSLAND, RIDGEMONT];
// OMNI's customers, tied to their Odoo records
const COMPANIES = PARTNERS.map(p => ({ id: p.id + 100, name: p.name, odoo_partner_id: p.id }));

let vid = 800, lid = 9000, oid = 7000;
const vehicle = (unit, customer, location) => ({ id: vid++, license_plate: `24-${unit}`, model_id: MODEL, state_id: LEASED, driver_id: [customer.id, customer.name], location });
const row = (unit, siteId) => ({ key: `n${unit}`, unit: `Trailer ${unit}`, trailer_id: Number(unit), site_id: Number(unit), site: siteId ? { id: siteId } : null });
function sub(customer, ref, qty = 1) {
    const order = { id: oid++, name: `SO0${oid}`, partner_id: [customer.id, customer.name], partner_shipping_id: false, plan_id: [1, 'Monthly Service'], client_order_ref: ref, start_date: '2026-06-01' };
    return { order, line: { id: lid++, order_id: [order.id, order.name], product_id: RENTAL, product_uom_qty: qty, price_unit: 1975, discount: 0 } };
}
const build = (pairs) => buildSubscriptions({ orders: pairs.map(p => p.order), lines: pairs.map(p => p.line), plans: PLANS, partners: PARTNERS, productName: 'BV+ TR1305 Rental' });

const SUBS = build([
    sub(GARRETT, 'Havana centennial, Colorado', 5),
    sub(GARRETT, 'Lo Hi Denver', 4),
    sub(GARRETT, 'Notary.Powers Place Colorado Springs 3BVT', 3),
    sub(GARRETT, 'Flying Horse Co Springs', 4),
    sub(GARRETT, 'Nexton Summer Sc', 4),
    sub(GARRETT, 'North Charleston', 4),
    sub(GARRETT, 'Pleasant Grove Rogers Arkansas', 4),
    sub(CHEROKEE, 'PO# 1925120140 / Chi Chil’Tah Vanderwagen, NM 1BVT'),
    sub(CHEROKEE, 'PO# 1925120141 / Crystal Boarding School Navajo, NM 1BVT'),
    sub(CONCO, '25039-Hotel Indigo O’Rourke Wichita'),
    sub(JACO_GC, 'Dodge City Boot Hill Casino Hotel'),
    sub(SLAM, 'SLAM K-12 School - 1 Year Agreement'),
    sub(CROSSLAND, '24KS37 - Wilks Stadium WSU'),
    sub(CROSSLAND, 'Celina HS Football Stadium - Job # 25TX08'),
    sub(CROSSLAND, "Dave Galyen's opportunity"),
    sub(RIDGEMONT, 'Rosamond Crossing - SEC - Job #2500201'),
    sub(RIDGEMONT, 'Rosamond Crossing - NEC - 2500301'),
]);
const SITES = [
    { id: 1, name: 'Big View HQ', is_headquarters: true, company_id: null },
    { id: 17, name: 'Centennial, Colorado', address: 'East Easter Avenue, Centennial, Colorado, 80114', company_id: 140 },
    { id: 18, name: 'Denver, Colorado', company_id: 140 },
    { id: 19, name: 'Colorado Springs, Colorado #1', company_id: 140 },
    { id: 20, name: 'Colorado Springs, Colorado #3', company_id: 140 },
    { id: 21, name: 'North Charleston, South Carolina', company_id: 140 },
    { id: 22, name: 'Berkeley County, South Carolina', company_id: 140 },
    { id: 23, name: 'Bentonville, Arkansas #2', company_id: 140 },
    { id: 24, name: 'Andover, Kansas', company_id: null },
    { id: 25, name: 'Colorado Springs, Colorado #4', company_id: 140 },
    { id: 26, name: 'Fort Myers, Florida #1', company_id: null },
    { id: 30, name: 'Chi Chil Tah / Chéchʼiltah, New Mexico #2', company_id: 141 },
    { id: 31, name: 'Wichita, Kansas #2', company_id: null },
    { id: 32, name: 'Ford County, Kansas', company_id: 143 },
    { id: 33, name: 'Henderson, Nevada', company_id: 145 },
    { id: 34, name: 'Wichita, Kansas #14', company_id: 146 },
    { id: 35, name: 'Anna, Texas', address: 'Rosamond Parkway, Anna, Texas', company_id: 147 },
];
const ROWS = [row(550, 19), row(551, 20), row(620, 31), row(508, 34), row(536, 1), row(514, 24), row(537, 24), row(516, 25), row(528, 26)];
const VEHICLES = [
    vehicle(550, GARRETT, 'Powers Place'),               // Odoo's location for the trailer names the job
    vehicle(551, GARRETT, 'Colorado Springs'),
    vehicle(620, CONCO, 'Hotel Indigo'),
    vehicle(508, CROSSLAND, 'WSU Wilks stadium'),
    vehicle(536, GARRETT, 'Lo Hi'),                      // in the yard: says nothing about any site
    vehicle(514, GARRETT, 'Havanah'),                    // moved; Odoo still has the old job
    vehicle(537, GARRETT, '2777 Zuni St, Denver, CO 80211'),
    vehicle(516, GARRETT, 'Havanah'),
    vehicle(528, GARRETT, '11486 Somerstone Drive Colorado Springs, CO'),
];
const found = siteJobs({ subs: SUBS, rows: ROWS, vehicles: VEHICLES, partners: PARTNERS, sites: SITES, companies: COMPANIES });
const jobAt = (id) => found.sites.find(s => s.site_id === id)?.job_name ?? null;
const howAt = (id) => found.sites.find(s => s.site_id === id)?.jobs[0].how ?? null;

test('a reference nobody typed is not a job name', () => {
    assert.equal(jobName("Dave Galyen's opportunity"), null);
    assert.equal(jobName('  Lo Hi   Denver '), 'Lo Hi Denver');
    assert.equal(jobName(null), null);
    assert.equal(listJobs(SUBS).some(j => /opportunity/.test(j.ref)), false);
});

test('one company under two Odoo names is one company', () => {
    assert.equal(sameCompany('Jaco', 'Jaco General Contractor'), true);
    assert.equal(sameCompany('JE Dunn Construction', 'JE Dunn Construction Company'), true);
    assert.equal(sameCompany('Conco Construction', 'Crossland Construction'), false);
});

test('a site takes the job whose reference names it', () => {
    assert.equal(jobAt(17), 'Havana centennial, Colorado');
    assert.equal(jobAt(18), 'Lo Hi Denver');
    assert.equal(jobAt(21), 'North Charleston');
    assert.equal(jobAt(30), 'PO# 1925120140 / Chi Chil’Tah Vanderwagen, NM 1BVT');
    assert.equal(howAt(17), 'name');
});

test('Odoo’s location for a trailer on the site counts as a description of the site', () => {
    assert.equal(jobAt(19), 'Notary.Powers Place Colorado Springs 3BVT');   // "Powers Place"
    assert.equal(jobAt(34), '24KS37 - Wilks Stadium WSU');                  // "WSU Wilks stadium", not the other stadium
    assert.equal(jobAt(31), '25039-Hotel Indigo O’Rourke Wichita');         // the site has no customer; the trailer's does
});

test('two jobs fit one site and nothing tells them apart: no name, and it is reported', () => {
    assert.equal(jobAt(35), null);
    const tie = found.ambiguous.find(a => a.site_id === 35);
    assert.deepEqual(tie.jobs.map(j => j.ref).sort(), ['Rosamond Crossing - NEC - 2500301', 'Rosamond Crossing - SEC - Job #2500201']);
});

test('two jobs fit, and the other one already has its own site: this is the one that is left', () => {
    assert.equal(jobAt(19), 'Notary.Powers Place Colorado Springs 3BVT');
    assert.equal(jobAt(20), 'Flying Horse Co Springs');
    assert.equal(howAt(20), 'left');
    assert.equal(jobAt(25), 'Flying Horse Co Springs');
});

test('what is left pairs off when there is one job and one site left in a state', () => {
    assert.equal(jobAt(22), 'Nexton Summer Sc');                 // North Charleston took its own; one SC job and one SC site remain
    assert.equal(howAt(22), 'state');
    assert.equal(jobAt(23), 'Pleasant Grove Rogers Arkansas');
});

test('a customer with one job and one site: that site is that job, across a naming split', () => {
    assert.equal(jobAt(33), 'SLAM K-12 School - 1 Year Agreement');
    assert.equal(howAt(33), 'only');
    assert.equal(jobAt(32), 'Dodge City Boot Hill Casino Hotel');   // site is Jaco's, the subscription is Jaco General Contractor's
});

test('the yard never gets a job name, and a job with no site is listed', () => {
    assert.equal(jobAt(1), null);
    assert.ok(found.unplaced.some(j => j.ref === 'Celina HS Football Stadium - Job # 25TX08'));
    assert.equal(found.unplaced.some(j => j.ref === 'Lo Hi Denver'), false);
});

test('a trailer that has moved does not take its old job with it', () => {
    assert.equal(jobAt(24), null);              // "Havanah" and a Denver address, on a Kansas site: Havana is Centennial, Lo Hi is Denver
    assert.notEqual(jobAt(25), 'Havana centennial, Colorado');   // "Havanah" on a Colorado Springs site: Havana is still Centennial
    assert.equal(jobAt(26), null);              // Odoo has this trailer in Colorado; the site is in Florida
    assert.equal(jobAt(17), 'Havana centennial, Colorado');
});

test('a job naming another state is not this site’s job', () => {
    const subs = build([sub(SLAM, 'Laughlin Laydown Yard NV')]);
    const sites = [{ id: 5, name: 'Wichita, Kansas #1', company_id: 145 }];
    assert.deepEqual(siteJobs({ subs, rows: [], vehicles: [], partners: PARTNERS, sites, companies: COMPANIES }).sites, []);
});

const match = (subject) => matchRequestToJob(subject, SUBS);

test('a request that names the customer and the job is about that job', () => {
    const m = match('Garrett - Havana Project (Construction)');
    assert.equal(m.how, 'job');
    assert.deepEqual(m.jobs.map(j => j.ref), ['Havana centennial, Colorado']);
    assert.equal(m.customer.name, GARRETT.name);
    assert.deepEqual(match('EYE2813 Garrett - Flying Horse').jobs.map(j => j.ref), ['Flying Horse Co Springs']);
    assert.deepEqual(match('EYE13801 Garrett - Nexton ').jobs.map(j => j.ref), ['Nexton Summer Sc']);
});

test('a distinctive job word is enough without the customer; a short common one is not', () => {
    const m = match('EYE2783-CCRC - CCT Vanderwagen');
    assert.deepEqual(m.jobs.map(j => j.ref), ['PO# 1925120140 / Chi Chil’Tah Vanderwagen, NM 1BVT']);
    assert.equal(m.customer.name, CHEROKEE.name);
    assert.deepEqual(match('Investigate Stolen Tools from Powers Place').jobs.map(j => j.ref), ['Notary.Powers Place Colorado Springs 3BVT']);
    assert.equal(match('Check the hotel wifi'), null);            // two customers have a hotel
    assert.equal(match('Stadium lights'), null);
    assert.equal(match('Trailers Offline'), null);
    assert.equal(match('Cerbo remediation (master): get every trailer reporting'), null);
});

test('the customer alone: their one job, or just the customer when they have several', () => {
    const one = match('Investigate Missing Flagpole at Conco');
    assert.equal(one.how, 'only');
    assert.deepEqual(one.jobs.map(j => j.ref), ['25039-Hotel Indigo O’Rourke Wichita']);
    const many = match('EYE14801 - Garrett - Park Meadows');
    assert.equal(many.how, 'customer');
    assert.deepEqual(many.jobs, []);
    assert.equal(many.customer.name, GARRETT.name);
});

test('two jobs that fit equally come back together, for the caller to see if they share a site', () => {
    const m = match('Garrett - Colorado Springs');
    assert.equal(m.how, 'job');
    assert.equal(m.jobs.length, 2);
});

test('two orders for the same job fit equally and both come back, customer named or not', () => {
    const subs = build([
        sub(CHEROKEE, 'PO# 1925120140 / Chi Chil’Tah Vanderwagen, NM 1BVT'),
        sub(CHEROKEE, 'additional unit / Chi Chil’Tah Vanderwagen'),
        sub(CROSSLAND, '24KS37 - Wilks Stadium WSU'),
        sub(CROSSLAND, 'Celina HS Football Stadium - Job # 25TX08'),
    ]);
    const m = matchRequestToJob('EYE2783 - CCRC - CCT Vanderwagen', subs);
    assert.equal(m.jobs.length, 2);
    assert.equal(m.customer.name, CHEROKEE.name);
    assert.equal(matchRequestToJob('Stadium lights', subs), null);
});

test('two different customers in one subject: no guess', () => {
    assert.equal(match('Move trailer from Garrett to Conco'), null);
});
