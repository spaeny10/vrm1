// Which subscription pays for which trailer: suggestions and how sure they are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planBilling, lineTerms, buildSubscriptions, placeScore, suggestLinks, linkProblems } from './odooMatch.js';

const MODEL = [3, 'BigView/BV1305'];
const LEASED = [9, 'Deployed [ Leased ]'];
const STANDBY = [8, 'Stand by for Deployment'];
const RENTAL = [70, 'BV+ TR1305 Rental '];
const PLANS = [
    { id: 1, name: 'Monthly Service', billing_period_value: 1, billing_period_unit: 'month' },
    { id: 2, name: '28 Day service', billing_period_value: 4, billing_period_unit: 'week' },
    { id: 5, name: 'Yearly Service', billing_period_value: 1, billing_period_unit: 'year' },
    { id: 9, name: 'Quote Plan', billing_period_value: 2, billing_period_unit: 'week' },
];
const GARRETT = { id: 40, name: 'The Garrett Companies, LLC', is_company: true, commercial_partner_id: [40, 'The Garrett Companies, LLC'] };
const JON = { id: 45, name: 'Jon Badger', is_company: false, parent_id: [40, GARRETT.name], commercial_partner_id: [40, GARRETT.name], street: '1051 Greenwood Springs Blvd', city: 'Greenwood', state_id: [20, 'Indiana (US)'] };
const KOCH = { id: 42, name: 'Koch security', is_company: true, commercial_partner_id: [42, 'Koch security'] };
const PARTNERS = [GARRETT, JON, KOCH];

let vid = 800, lid = 9000, oid = 7000;
const vehicle = (plate, customer, location, state = LEASED) => ({ id: vid++, license_plate: plate, model_id: MODEL, state_id: state, driver_id: customer ? [customer.id, customer.name] : false, location });
const row = (unit, site = null, over = {}) => ({ key: `n${unit}`, unit: `Trailer ${unit}`, trailer_id: Number(unit), site_id: Number(unit), site, rental: { status: 'billing' }, ...over });
function sub(customer, ref, qty, { plan = 1, price = 1975, discount = 0 } = {}) {
    const order = { id: oid++, name: `SO0${oid}`, partner_id: [customer.id, customer.name], partner_shipping_id: [JON.id, 'Jon Badger'], plan_id: [plan, PLANS.find(p => p.id === plan).name], client_order_ref: ref, start_date: '2026-06-01' };
    const line = { id: lid++, order_id: [order.id, order.name], product_id: RENTAL, product_uom_qty: qty, price_unit: price, discount };
    return { order, line };
}
const build = (pairs) => buildSubscriptions({ orders: pairs.map(p => p.order), lines: pairs.map(p => p.line), plans: PLANS, partners: PARTNERS, productName: 'BV+ TR1305 Rental' });
const SITES = [
    { id: 17, name: 'Centennial, Colorado', address: 'East Easter Avenue, Centennial, Colorado, 80114' },
    { id: 30, name: 'Denver, Colorado', address: null },
    { id: 40, name: 'Knox County, Tennessee', address: null },
];
const site = (id) => ({ id, name: SITES.find(s => s.id === id).name });

test('a plan bills by calendar month or by 28 days; anything else is not understood', () => {
    assert.deepEqual(planBilling(PLANS[0]), { cycle: 'calendar_month', months: 1 });
    assert.deepEqual(planBilling(PLANS[1]), { cycle: '28_day', months: 1 });
    assert.deepEqual(planBilling(PLANS[2]), { cycle: 'calendar_month', months: 12 });
    assert.equal(planBilling(PLANS[3]), null);
    assert.equal(planBilling(undefined), null);
});

test('a monthly line pays for as many trailers as its quantity, at the discounted price', () => {
    assert.deepEqual(lineTerms({ product_uom_qty: 4, price_unit: 1975, discount: 20 }, PLANS[0]), { rate: 1580, cycle: 'calendar_month', slots: 4, unclear: null });
    assert.deepEqual(lineTerms({ product_uom_qty: 1, price_unit: 1975, discount: 36.75 }, PLANS[1]), { rate: 1249.19, cycle: '28_day', slots: 1, unclear: null });
});

test('on a yearly plan, quantity counts trailer-months: 12 is one trailer at the monthly price', () => {
    assert.deepEqual(lineTerms({ product_uom_qty: 12, price_unit: 1975, discount: 0 }, PLANS[2]), { rate: 1975, cycle: 'calendar_month', slots: 1, unclear: null });
    assert.deepEqual(lineTerms({ product_uom_qty: 24, price_unit: 1975, discount: 10 }, PLANS[2]), { rate: 1777.5, cycle: 'calendar_month', slots: 2, unclear: null });
    const odd = lineTerms({ product_uom_qty: 9, price_unit: 1975, discount: 0 }, PLANS[2]);
    assert.equal(odd.slots, 1);
    assert.equal(odd.unclear, 'quantity');
});

test('a plan OMNI cannot bill, or a line with no price, is marked unclear and offers no slots', () => {
    assert.equal(lineTerms({ product_uom_qty: 2, price_unit: 1975, discount: 0 }, PLANS[3]).unclear, 'plan');
    assert.equal(lineTerms({ product_uom_qty: 2, price_unit: 0, discount: 0 }, PLANS[0]).unclear, 'price');
    assert.equal(lineTerms({ product_uom_qty: 2, price_unit: 0, discount: 0 }, PLANS[0]).slots, 0);
});

test('the job is read from the reference, not from a delivery address that is just the customer\'s office', () => {
    const [s] = build([sub(GARRETT, 'Lo Hi Denver', 4)]);
    assert.equal(s.customer_id, 40);
    assert.equal(s.ship_text, '');
    assert.equal(s.ref, 'Lo Hi Denver');
    assert.equal(s.slots, 4);
    const yard = { id: 46, name: 'Garrett, Lo Hi yard', type: 'delivery', is_company: false, commercial_partner_id: [40, GARRETT.name], street: '2777 Zuni St', city: 'Denver', state_id: [6, 'Colorado (US)'] };
    const pair = sub(GARRETT, false, 1);
    pair.order.partner_shipping_id = [46, yard.name];
    const [d] = buildSubscriptions({ orders: [pair.order], lines: [pair.line], plans: PLANS, partners: [...PARTNERS, yard], productName: 'BV+ TR1305 Rental' });
    assert.match(d.ship_text, /2777 Zuni St Denver Colorado/);
});

test('place names match across spellings, and a shared state alone counts for little', () => {
    assert.equal(placeScore('Lo Hi Denver', ['2777 Zuni St, Denver, CO 80211', 'Denver, Colorado']), 1);
    assert.equal(placeScore('Allison Point Indy', ['8580 Allison Pointe Blvd, Indianapolis, IN 46250']), 0.67);
    assert.equal(placeScore('Nexton Summer Sc', ['Nexton, SC', 'Berkeley County, South Carolina']), 0.6);
    assert.equal(placeScore('Douglas County CO', ['Longmont II Longmont Co', 'Longmont, Colorado']), 0.2);
    assert.equal(placeScore('everange Jacksonville Fl', ['12331 Ever Range Pkwy, Jacksonville, FL 32256', 'Knox County, Tennessee']), 0.6);
    assert.equal(placeScore('', ['anything']), 0);
});

test('a customer with one subscription: its trailers match with high confidence', () => {
    const subs = build([sub(KOCH, 'Ice rink', 2)]);
    const r = suggestLinks({
        subs, partners: PARTNERS, sites: SITES,
        vehicles: [vehicle('23-501', KOCH, 'Wichita, KS Ice skate rink'), vehicle('24-505', KOCH, 'somewhere else')],
        rows: [row(501), row(505)],
    });
    assert.equal(r.groups.length, 1);
    assert.deepEqual(r.groups[0].trailers.map(t => t.suggestion.confidence), ['high', 'high']);
    assert.equal(r.summary.high, 2);
    assert.equal(r.groups[0].unused, 0);
});

test('a customer with several subscriptions: trailers go to the job their location names', () => {
    const denver = sub(GARRETT, 'Lo Hi Denver', 2), cent = sub(GARRETT, 'Havana centennial, Colorado', 2);
    const subs = build([denver, cent]);
    const r = suggestLinks({
        subs, partners: PARTNERS, sites: SITES,
        vehicles: [vehicle('25-607', GARRETT, '2777 Zuni St, Denver, CO 80211'), vehicle('25-635', GARRETT, '2777 Zuni St, Denver, CO 80211'),
            vehicle('24-510', GARRETT, '8600 S Valley Hwy, Englewood, CO 80112'), vehicle('24-514', GARRETT, 'Havanah')],
        rows: [row(607, site(30)), row(635, site(30)), row(510, site(17)), row(514, site(40))],
    });
    const by = Object.fromEntries(r.groups[0].trailers.map(t => [t.unit, t.suggestion]));
    assert.equal(by['Trailer 607'].order_id, denver.order.id);
    assert.equal(by['Trailer 635'].order_id, denver.order.id);
    assert.equal(by['Trailer 607'].confidence, 'high');
    assert.equal(by['Trailer 510'].order_id, cent.order.id);
    assert.equal(by['Trailer 514'].order_id, cent.order.id);      // "Havanah" is the Havana job even though OMNI has it in Tennessee
    assert.equal(r.groups[0].unpaid, 0);
    assert.equal(r.groups[0].unused, 0);
});

test('more leased trailers than paid slots: the extra one is reported, not squeezed in', () => {
    const subs = build([sub(KOCH, 'Ice rink', 1)]);
    const r = suggestLinks({ subs, partners: PARTNERS, sites: SITES, vehicles: [vehicle('23-501', KOCH, 'rink'), vehicle('24-505', KOCH, 'rink')], rows: [row(501), row(505)] });
    assert.equal(r.groups[0].trailers.filter(t => t.suggestion).length, 1);
    assert.equal(r.groups[0].unpaid, 1);
    assert.equal(r.summary.unpaid, 1);
});

test('more paid slots than trailers is reported as unused', () => {
    const subs = build([sub(KOCH, 'Ice rink', 3)]);
    const r = suggestLinks({ subs, partners: PARTNERS, sites: SITES, vehicles: [vehicle('23-501', KOCH, 'rink')], rows: [row(501)] });
    assert.equal(r.groups[0].unused, 2);
});

test('a trailer nothing points anywhere is a low-confidence guess into whatever slot is left', () => {
    const subs = build([sub(GARRETT, 'Lo Hi Denver', 1), sub(GARRETT, 'Inspire AZ', 1)]);
    const r = suggestLinks({ subs, partners: PARTNERS, sites: SITES, vehicles: [vehicle('25-607', GARRETT, 'Denver, CO'), vehicle('25-599', GARRETT, 'yard')], rows: [row(607), row(599)] });
    const by = Object.fromEntries(r.groups[0].trailers.map(t => [t.unit, t.suggestion.confidence]));
    assert.deepEqual(by, { 'Trailer 599': 'low', 'Trailer 607': 'high' });
});

test('suggestions never cross customers, and a stand-by trailer is not offered', () => {
    const subs = build([sub(KOCH, 'Ice rink', 5)]);
    const r = suggestLinks({ subs, partners: PARTNERS, sites: SITES, vehicles: [vehicle('25-607', GARRETT, 'Ice rink'), vehicle('24-517', KOCH, 'Ice rink', STANDBY)], rows: [row(607), row(517)] });
    const garrett = r.groups.find(g => g.customer_id === 40);
    assert.equal(garrett.trailers[0].suggestion, null);
    assert.equal(garrett.unpaid, 1);
    assert.equal(r.groups.find(g => g.customer_id === 42).trailers.length, 0);
});

test('confirmed links hold their slots and are not suggested again; "no subscription" is respected', () => {
    const one = sub(KOCH, 'Ice rink', 2);
    const subs = build([one]);
    const r = suggestLinks({
        subs, partners: PARTNERS, sites: SITES,
        vehicles: [vehicle('23-501', KOCH, 'rink'), vehicle('24-505', KOCH, 'rink'), vehicle('24-506', KOCH, 'rink')],
        rows: [row(501), row(505), row(506)],
        links: [{ trailer_id: 501, odoo_line_id: one.line.id, status: 'confirmed' }, { trailer_id: 506, odoo_line_id: null, status: 'no_subscription' }],
    });
    const by = Object.fromEntries(r.groups[0].trailers.map(t => [t.unit, t]));
    assert.equal(by['Trailer 501'].suggestion, null);
    assert.equal(by['Trailer 501'].link.status, 'confirmed');
    assert.equal(by['Trailer 505'].suggestion.line_id, one.line.id);
    assert.equal(by['Trailer 506'].suggestion, null);
    assert.equal(r.groups[0].unused, 0);
    assert.deepEqual([r.summary.confirmed, r.summary.no_subscription, r.summary.high], [1, 1, 1]);
});

test('a subscription with an unclear quantity is never a high-confidence match', () => {
    const subs = build([sub(KOCH, 'Ice rink', 9, { plan: 5 })]);
    const r = suggestLinks({ subs, partners: PARTNERS, sites: SITES, vehicles: [vehicle('23-501', KOCH, 'rink')], rows: [row(501)] });
    assert.equal(r.groups[0].trailers[0].suggestion.confidence, 'medium');
});

test('an unregistered trailer is left out; one with no rental yet can still be matched', () => {
    const subs = build([sub(KOCH, 'Ice rink', 2)]);
    const r = suggestLinks({ subs, partners: PARTNERS, sites: SITES, vehicles: [vehicle('23-501', KOCH, 'rink'), vehicle('25-610', KOCH, 'rink')], rows: [row(501, null, { trailer_id: null }), row(610, null, { rental: null })] });
    assert.deepEqual(r.groups[0].trailers.map(t => [t.unit, t.rental_status]), [['Trailer 610', null]]);
});

test('confirmed links that no longer match Odoo are raised for a person', () => {
    const one = sub(KOCH, 'Ice rink', 1, { discount: 10 });
    const subs = build([one]);
    const links = [
        { trailer_id: 501, odoo_line_id: one.line.id, status: 'confirmed' },
        { trailer_id: 505, odoo_line_id: one.line.id, status: 'confirmed' },
        { trailer_id: 506, odoo_line_id: 12345, odoo_order_name: 'SO0999', status: 'confirmed' },
    ];
    const rentalsByTrailer = new Map([[501, { rate_amount: 1975, rate_cycle: 'calendar_month', odoo_line_id: one.line.id }], [505, { rate_amount: 1777.5, rate_cycle: 'calendar_month', odoo_line_id: one.line.id }]]);
    const problems = linkProblems({ links, subs, rentalsByTrailer });
    assert.deepEqual(problems.map(p => [p.type, p.trailer_id ?? null]), [['price_changed', 501], ['ended', 506], ['over_quantity', null]]);
    assert.deepEqual(problems[0].to, { rate: 1777.5, cycle: 'calendar_month' });
});
