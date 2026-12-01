// Sites come from Odoo subscriptions, and people place trailers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSiteSetup, listOrders, siteNameFor, subscriptionState, companyFor, km } from './siteSetup.js';

const sub = (order_id, name, ref, customer_id, customer_name, slots = 1, extra = {}) =>
    ({ order_id, line_id: order_id * 10, name, ref, customer_id, customer_name, slots, plan: 'Monthly Service', ship_text: '', ended: false, ...extra });

const HQ = { id: 1, name: 'Big View HQ', is_headquarters: true, latitude: null, longitude: null, status: 'active' };
const YARD = { latitude: 37.679, longitude: -97.030 };
const site = (id, name, latitude, longitude, extra = {}) => ({ id, name, latitude, longitude, is_headquarters: false, status: 'active', address: `${name} address`, ...extra });
let n = 0;
const row = (unit, s, pos, extra = {}) => ({
    key: `k${++n}`, unit, trailer_id: n, site_id: 1000 + n, site_ids: [1000 + n],
    site: s ? { id: s.id, name: s.name, is_hq: !!s.is_headquarters } : null,
    latitude: pos?.latitude ?? null, longitude: pos?.longitude ?? null, online: !!pos, rental: null, ...extra,
});
const confirmed = (r, order_id) => ({ trailer_id: r.trailer_id, unit: r.unit, link: { status: 'confirmed', odoo_order_id: order_id }, suggestion: null });
const suggested = (r, order_id, confidence) => ({ trailer_id: r.trailer_id, unit: r.unit, link: null, suggestion: { order_id, confidence } });
const leased = (r) => ({ trailer_id: r.trailer_id, unit: r.unit, link: null, suggestion: null });

// A cut of the real fleet on 2026-12-01
const garrett = { id: 46, name: 'The Garrett Companies, LLC', odoo_partner_id: 900 };
const NEXTON = { latitude: 33.051, longitude: -80.154 }, LOHI = { latitude: 39.758, longitude: -105.016 }, PHX = { latitude: 33.778, longitude: -112.123 };
const berkeley = site(73, 'Berkeley County, South Carolina', 33.051, -80.154);
const andover = site(88, 'Andover, Kansas', 37.679, -97.030);            // the yard under another name
const denver = site(172, 'Denver, Colorado', 39.758, -105.016);
const phoenix = site(25, 'Phoenix, Arizona #2', 33.778, -112.123);
const subs = [
    sub(5219, 'SO05219', 'Nexton Summer Sc', 900, 'The Garrett Companies, LLC', 4),
    sub(7330, 'SO07330', 'Lo Hi Denver', 900, 'The Garrett Companies, LLC', 4),
    sub(5521, 'SO05521', 'Inspire AZ', 900, 'The Garrett Companies, LLC', 4),
    sub(7082, 'SO07082', '', 950, 'Washmore Installations, LLC', 2),
    sub(7237, 'SO07237', "Maria Spadaccini's opportunity", 960, 'Midwest City OK', 4),
];
function fleet() {
    n = 0;
    const r = {
        t600: row('Trailer 600', berkeley, NEXTON), t601: row('Trailer 601', berkeley, NEXTON),
        t607: row('Trailer 607', denver, LOHI), t536: row('Trailer 536', andover, LOHI, { rental: { id: 9 } }),
        t580: row('Trailer 580', phoenix, PHX, { rental: { id: 10 } }),           // Odoo has no customer on it: no subscription found
        t514: row('trailer 514', andover, null, { latitude: 37.679, longitude: -97.030, rental: { id: 11 } }),   // offline, last seen in the yard
        t5019: row('Trailer 5019', andover, YARD), rk: row('RK211-202', HQ, YARD),
        t633: row('Trailer 633', andover, { latitude: 36.237, longitude: -115.231 }),
    };
    const groups = [{ customer_id: 900, trailers: [suggested(r.t600, 5219, 'medium'), suggested(r.t601, 5219, 'medium'), confirmed(r.t607, 7330), confirmed(r.t536, 7330), suggested(r.t514, 7330, 'low')] },
        { customer_id: 970, trailers: [leased(r.t633)] }];
    return { r, plan: planSiteSetup({ subs, groups, rows: Object.values(r), sites: [HQ, berkeley, andover, denver, phoenix], companies: [garrett] }) };
}

test('every live subscription gets a site, named by its Customer Reference', () => {
    const { plan } = fleet();
    assert.deepEqual(plan.sites.map(s => s.name), ['Nexton Summer Sc', 'Inspire AZ', 'Washmore Installations, LLC (SO07082)', 'Midwest City OK (SO07237)', 'Lo Hi Denver']);
    assert.deepEqual(plan.sites.filter(s => s.needs_name).map(s => s.order_name), ['SO07082', 'SO07237']);     // blank, and "…'s opportunity"
    assert.equal(plan.summary.subscriptions, 5);
});

test('a subscription takes over the site its trailers are on, and keeps it', () => {
    const { plan } = fleet();
    const nexton = plan.sites.find(s => s.order_name === 'SO05219');
    assert.deepEqual([nexton.action, nexton.site_id, nexton.was], ['reuse', 73, 'Berkeley County, South Carolina']);
    assert.deepEqual(nexton.trailers, ['Trailer 600', 'Trailer 601']);
    assert.equal(nexton.company_id, 46);
    const lohi = plan.sites.find(s => s.order_name === 'SO07330');
    assert.deepEqual([lohi.action, lohi.site_id], ['reuse', 172]);            // not the yard site 536 was left on
    assert.deepEqual(lohi.trailers, ['Trailer 607', 'Trailer 536']);
    assert.deepEqual([lohi.latitude, lohi.longitude], [39.758, -105.016]);
});

test('a subscription with no trailer found for it still gets a site, empty, for a person to fill', () => {
    const { plan } = fleet();
    const inspire = plan.sites.find(s => s.order_name === 'SO05521');
    assert.deepEqual([inspire.action, inspire.site_id, inspire.trailers.length, inspire.latitude], ['create', null, 0, null]);
    assert.equal(plan.sites.find(s => s.order_name === 'SO07082').no_customer, true);       // the customer is not in OMNI yet
});

test('no subscription: Site Unknown, wherever OMNI had it', () => {
    const { plan } = fleet();
    const by = (u) => plan.trailers.find(t => t.unit === u);
    assert.deepEqual([by('Trailer 580').to, by('Trailer 580').site_name], ['unknown', null]);
    assert.equal(by('Trailer 633').to, 'unknown');                             // leased in Odoo, in Las Vegas, nothing pays for it
    // a guess places nothing, but is kept as a hint for whoever places it
    assert.deepEqual([by('trailer 514').to, by('trailer 514').hint.order_name], ['unknown', 'SO07330']);
    assert.equal(plan.summary.unknown, 3);
    assert.equal(plan.summary.unknown_on_rent, 2);
    assert.equal(plan.summary.unknown_with_hint, 1);
});

test('nobody paying and standing in the yard: the yard', () => {
    const { plan } = fleet();
    const by = (u) => plan.trailers.find(t => t.unit === u);
    assert.deepEqual([by('Trailer 5019').to, by('Trailer 5019').site_name, by('Trailer 5019').moves], ['hq', 'Big View HQ', true]);
    assert.deepEqual([by('RK211-202').to, by('RK211-202').moves], ['hq', false]);
});

test('the old sites nothing took over are put away, not deleted', () => {
    const { plan } = fleet();
    assert.deepEqual(plan.retire.map(s => s.name), ['Andover, Kansas', 'Phoenix, Arizona #2']);
    assert.equal(plan.summary.sites_retire, 2);
});

test('trailers of one subscription in two places: no pin, and it is said', () => {
    n = 0;
    const a = row('Trailer 516', denver, LOHI), b = row('Trailer 542', site(154, 'Springfield, Missouri', 37.247, -93.224), { latitude: 37.247, longitude: -93.224 }), c = row('Trailer 635', denver, LOHI);
    const plan = planSiteSetup({ subs, groups: [{ customer_id: 900, trailers: [confirmed(a, 7330), confirmed(b, 7330), confirmed(c, 7330)] }], rows: [a, b, c], sites: [HQ, denver], companies: [garrett] });
    const lohi = plan.sites.find(s => s.order_name === 'SO07330');
    assert.deepEqual(lohi.apart, ['Trailer 542']);
    assert.deepEqual([lohi.latitude, lohi.longitude], [null, null]);
    assert.equal(plan.summary.sites_apart, 1);
});

test('two subscriptions wanting one old site: the one with more trailers there has it', () => {
    n = 0;
    const shared = site(20, 'McKinney, Texas #2', 33.165, -96.640), pos = { latitude: 33.165, longitude: -96.640 };
    const two = [sub(5323, 'SO05323', 'Sunset Amphitheater McKinney', 800, 'Crossland', 3), sub(6813, 'SO06813', 'Rosamond Crossing - NEC', 810, 'Ridgemont', 3)];
    const a = row('Trailer 573', shared, pos), b = row('Trailer 574', shared, pos), c = row('Trailer 568', shared, pos);
    const plan = planSiteSetup({ subs: two, groups: [{ trailers: [suggested(a, 5323, 'medium'), suggested(b, 5323, 'medium'), confirmed(c, 6813)] }], rows: [a, b, c], sites: [HQ, shared], companies: [] });
    assert.deepEqual(plan.sites.map(s => [s.order_name, s.action, s.site_id]), [['SO05323', 'reuse', 20], ['SO06813', 'create', null]]);
    assert.equal(plan.retire.length, 0);
});

test('more trailers than the subscription pays for is pointed out', () => {
    n = 0;
    const rows = [1, 2, 3].map(i => row(`Trailer 61${i}`, null, null));
    const plan = planSiteSetup({ subs: [sub(7082, 'SO07082', 'Washmore', 950, 'Washmore', 2)], groups: [{ trailers: rows.map(r => confirmed(r, 7082)) }], rows, sites: [HQ], companies: [] });
    assert.equal(plan.sites[0].over, 1);
});

test('run again after it is done: nothing left to do', () => {
    const { r, plan } = fleet();
    // as the database stands afterwards
    const after = [HQ, { ...berkeley, name: 'Nexton Summer Sc' }, { ...denver, name: 'Lo Hi Denver' }, site(200, 'Inspire AZ', null, null), site(201, 'Washmore Installations, LLC (SO07082)', null, null), site(202, 'Midwest City OK (SO07237)', null, null),
        { ...andover, status: 'archived' }, { ...phoenix, status: 'archived' }];
    const siteOrders = [[5219, 73], [7330, 172], [5521, 200], [7082, 201], [7237, 202]].map(([odoo_order_id, job_site_id]) => ({ odoo_order_id, job_site_id }));
    const where = new Map(plan.trailers.map(t => [t.unit, t.to === 'site' ? after.find(s => s.name === t.site_name) : t.to === 'hq' ? HQ : null]));
    const rows = Object.values(r).map(x => ({ ...x, site: where.get(x.unit) ? { id: where.get(x.unit).id, name: where.get(x.unit).name, is_hq: !!where.get(x.unit).is_headquarters } : null }));
    const groups = [{ trailers: [suggested(r.t600, 5219, 'medium'), suggested(r.t601, 5219, 'medium'), confirmed(r.t607, 7330), confirmed(r.t536, 7330), suggested(r.t514, 7330, 'low')] }];
    const again = planSiteSetup({ subs, groups, rows, sites: after, companies: [garrett], siteOrders });
    assert.deepEqual(again.sites.map(s => s.action), ['keep', 'keep', 'keep', 'keep', 'keep']);
    assert.equal(again.trailers.filter(t => t.moves).length, 0);
    assert.equal(again.retire.length, 0);
});

test('orders, names and whether a site is paid for', () => {
    assert.equal(listOrders([sub(1, 'SO1', 'A', 5, 'C', 2), { ...sub(1, 'SO1', 'A', 5, 'C', 3), line_id: 11 }, sub(2, 'SO2', 'B', 5, 'C', 1, { ended: true })]).map(o => `${o.order_name}:${o.slots}`).join(), 'SO1:5');
    const taken = new Set();
    assert.equal(siteNameFor({ ref: 'HQ Yard', order_name: 'SO1', customer_name: 'A' }, taken).name, 'HQ Yard');
    assert.equal(siteNameFor({ ref: 'hq yard', order_name: 'SO2', customer_name: 'B' }, taken).name, 'hq yard (SO2)');
    assert.equal(subscriptionState([], new Set([1])), 'none');
    assert.equal(subscriptionState([{ odoo_order_id: 1 }, { odoo_order_id: 2 }], new Set([2])), 'active');
    assert.equal(subscriptionState([{ odoo_order_id: 1 }], new Set([2])), 'ended');
    assert.ok(Math.abs(km(39.558, -104.869, 39.590, -104.869) - 3.56) < 0.05);
});

test('a customer entered in OMNI before Odoo was connected is found by name', () => {
    const acme = { id: 3, name: 'Acme Construction', odoo_partner_id: null }, linked = { id: 4, name: 'Other', odoo_partner_id: 77 };
    assert.equal(companyFor({ customer_id: 77, customer_name: 'ACME CONSTRUCTION, INC.' }, [acme, linked]).id, 4);
    assert.equal(companyFor({ customer_id: 12, customer_name: 'ACME CONSTRUCTION, INC.' }, [acme, linked]).id, 3);
    assert.equal(companyFor({ customer_id: 12, customer_name: 'Nobody Known' }, [acme, linked]), null);
});

test('a subscription does not take over a site its trailers have left', () => {
    // Trailer 505 moved from the El Dorado refinery to Koch's winter festival downtown; OMNI still had it on the refinery site
    n = 0;
    const refinery = site(84, 'Butler County, Kansas', 37.788, -96.880);
    const koch = [sub(7468, 'SO07468', 'Somewhere Winter 2026 | The Wave', 700, 'Koch security', 2)];
    const t505 = row('Trailer 505', refinery, { latitude: 37.690, longitude: -97.331 });
    const plan = planSiteSetup({ subs: koch, groups: [{ trailers: [confirmed(t505, 7468)] }], rows: [t505], sites: [HQ, refinery], companies: [] });
    assert.deepEqual([plan.sites[0].action, plan.sites[0].site_id, plan.sites[0].latitude], ['create', null, 37.69]);
    assert.deepEqual(plan.retire.map(s => s.name), ['Butler County, Kansas']);
    // ...but a site already matched to the subscription by name keeps it: only the pin was wrong
    const named = { ...refinery, odoo_order_name: 'SO07468' };
    const again = planSiteSetup({ subs: koch, groups: [{ trailers: [confirmed(t505, 7468)] }], rows: [t505], sites: [HQ, named], companies: [] });
    assert.deepEqual([again.sites[0].action, again.sites[0].site_id, again.sites[0].pin_moved], ['reuse', 84, true]);
});

test('the yard gets a pin from the trailers standing in it', () => {
    const { plan } = fleet();
    assert.deepEqual(plan.hq_point, { latitude: 37.679, longitude: -97.03 });
    const pinned = planSiteSetup({ subs: [], groups: [], rows: [], sites: [{ ...HQ, latitude: 37.679, longitude: -97.03 }], companies: [] });
    assert.equal(pinned.hq_point, null);
});
