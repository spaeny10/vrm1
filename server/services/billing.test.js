// Billing: what a rental accrues. Existing behaviour is pinned here so that adding
// Odoo-priced rentals cannot move a rate-card or hand-priced figure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceRental, computeMonthCharges, buildStatements, fixedCycleCard } from './billing.js';

const TIERS = [
    { name: 'Standard', min_units: 1, max_units: 9, discount_pct: 0 },
    { name: 'Bronze', min_units: 10, max_units: 24, discount_pct: 7.25 },
];
const CARDS = { BV1305: { monthly: { billing_cycle: 'calendar_month', base_rate: 2250 }, '6_month': { billing_cycle: '28_day', base_rate: 2050 }, '1_year': { billing_cycle: '28_day', base_rate: 1923 } } };
// Twelve Garrett trailers on rent all year: enough for the Bronze volume tier
const WINDOWS = Array.from({ length: 12 }, () => ({ company_id: 5, billing_start: '2026-01-01', billing_stop: null }));
const CTX = { cardsByProductTerm: CARDS, tiers: TIERS, windows: WINDOWS };
const rental = (over = {}) => ({ id: 1, unit_number: 'Trailer 504', product_code: 'BV1305', commitment_term: 'monthly', company_id: 5, company_name: 'Garrett', status: 'billing', billing_start: '2026-09-01', billing_stop: '2026-10-31', rate_amount: null, rate_period: 'month', rate_cycle: null, rollback_amount: null, odoo_line_id: null, ...over });

test('a rate-card rental still bills the card with the customer\'s volume tier', () => {
    const p = priceRental(rental(), CTX);
    assert.equal(p.pricing_source, 'rate_card');
    assert.equal(p.volume_tier.name, 'Bronze');
    assert.equal(p.effective_rate, 2086.88);
    assert.equal(p.accrued_amount, 4173.75);                 // two full calendar months at 2,250 less 7.25%
    assert.deepEqual(computeMonthCharges(rental(), CTX, '2026-09'), { days: 30, amount: 2086.88 });
});

test('a hand-entered rate still bills per day on a 28-day month', () => {
    const r = rental({ rate_amount: 1400, rate_period: 'month' });
    const p = priceRental(r, CTX);
    assert.equal(p.pricing_source, 'manual');
    assert.equal(p.accrued_amount, 3050);                    // 61 days at 1,400 / 28
    assert.deepEqual(computeMonthCharges(r, CTX, '2026-09'), { days: 30, amount: 1500 });
});

test('an Odoo monthly price bills exactly that price for a full calendar month', () => {
    const r = rental({ rate_amount: 1777.5, rate_cycle: 'calendar_month', odoo_line_id: 9001 });
    const p = priceRental(r, CTX);
    assert.equal(p.pricing_source, 'odoo');
    assert.equal(p.effective_rate, 1777.5);
    assert.equal(p.billing_cycle, 'calendar_month');
    assert.equal(p.volume_tier, null);                       // Odoo's discount is already in the price
    assert.equal(p.accrued_amount, 3555);                    // September + October, no 28-day over-billing
    assert.deepEqual(computeMonthCharges(r, CTX, '2026-09'), { days: 30, amount: 1777.5 });
    assert.deepEqual(computeMonthCharges(r, CTX, '2026-10'), { days: 31, amount: 1777.5 });
});

test('an Odoo monthly price is prorated by the month\'s real length for a part month', () => {
    const r = rental({ rate_amount: 1975, rate_cycle: 'calendar_month', odoo_line_id: 9001, billing_start: '2026-09-16', billing_stop: '2026-09-30' });
    assert.deepEqual(computeMonthCharges(r, CTX, '2026-09'), { days: 15, amount: 987.5 });
});

test('an Odoo 28-day price bills that price every 28 days', () => {
    const r = rental({ rate_amount: 1249.19, rate_cycle: '28_day', odoo_line_id: 9002, billing_start: '2026-09-01', billing_stop: '2026-10-26' });
    const p = priceRental(r, CTX);
    assert.equal(p.accrued_amount, 2498.38);                 // exactly two 28-day cycles
    assert.equal(p.billing_cycle, '28_day');
});

test('a fixed price with no Odoo link is labelled fixed, and an unknown cycle falls back to the hand-entered rule', () => {
    assert.equal(priceRental(rental({ rate_amount: 1500, rate_cycle: 'calendar_month' }), CTX).pricing_source, 'fixed');
    assert.equal(fixedCycleCard({ rate_amount: 1500, rate_cycle: 'weekly' }), null);
    assert.equal(priceRental(rental({ rate_amount: 1500, rate_cycle: 'weekly' }), CTX).pricing_source, 'manual');
});

test('an Odoo-priced rental that has not started billing shows its rate and accrues nothing', () => {
    const p = priceRental(rental({ rate_amount: 1975, rate_cycle: 'calendar_month', odoo_line_id: 1, billing_start: null, billing_stop: null }), CTX);
    assert.equal(p.effective_rate, 1975);
    assert.equal(p.accrued_amount, null);
});

test('a statement mixes Odoo-priced and card-priced rentals for one customer', () => {
    const s = buildStatements([
        rental({ id: 1 }),
        rental({ id: 2, unit_number: 'Trailer 505', rate_amount: 1777.5, rate_cycle: 'calendar_month', odoo_line_id: 9001 }),
    ], CTX, '2026-09');
    assert.equal(s.companies.length, 1);
    assert.deepEqual(s.companies[0].lines.map(l => [l.unit_number, l.pricing_source, l.amount]), [['Trailer 504', 'rate_card', 2086.88], ['Trailer 505', 'odoo', 1777.5]]);
    assert.equal(s.grand_total, 3864.38);
});
