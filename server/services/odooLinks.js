// ============================================================
// Subscriptions and rentals: the review a person works through, and
// what confirming a match does.
//
// Confirming ties a trailer's rental to an Odoo subscription line:
// the rental takes Odoo's customer, price and billing cycle. A trailer
// Odoo has leased with no rental in OMNI gets one. Nothing here ever
// ends a rental; when Odoo stops, a person decides.
// ============================================================
import { ODOO_TRAILER_MODEL, ODOO_RENTAL_PRODUCT } from '../config.js';
import {
    getOdooRecords, getJobSites, getRentals, getCompaniesForOdoo, getOdooLinks,
    applyOdooLink, removeOdooLink, setOdooNoSubscription, updateOdooRentalPrice, insertAuditLog,
} from '../db.js';
import { buildTrailerBoard } from './board.js';
import { buildPricingContext, priceRental } from './billing.js';
import { buildSubscriptions, suggestLinks, linkProblems } from './odooMatch.js';
import { relatedCustomers } from './outlook.js';

const audit = (id, action, details, actor) => insertAuditLog('rental', id, action, details, actor).catch(() => { });
const BACKFILL_NOTE = 'Backfilled from job site assignment';

async function load() {
    const [orders, lines, plans, partners, vehicles, sites, rows, links, companies, rentals, ctx] = await Promise.all([
        getOdooRecords('sale.order', { includeMissing: true }), getOdooRecords('sale.order.line', { includeMissing: true }),
        getOdooRecords('sale.subscription.plan'), getOdooRecords('res.partner'), getOdooRecords('fleet.vehicle'),
        getJobSites(), buildTrailerBoard(), getOdooLinks(), getCompaniesForOdoo(), getRentals({ open: true }), buildPricingContext(),
    ]);
    const subs = buildSubscriptions({ orders, lines, plans, partners, productName: ODOO_RENTAL_PRODUCT });
    const rentalByTrailer = new Map(rentals.map(r => [r.trailer_id, priceRental(r, ctx)]));
    const companyByPartner = new Map(companies.filter(c => c.odoo_partner_id != null).map(c => [c.odoo_partner_id, c]));
    return { subs, partners, vehicles, sites, rows, links, rentalByTrailer, companyByPartner, plansSynced: plans.length > 0 };
}

// Live rental subscriptions and how many trailers they pay for (for the summary tiles)
export async function subscriptionTotals() {
    const [orders, lines, plans, partners] = await Promise.all([
        getOdooRecords('sale.order'), getOdooRecords('sale.order.line'), getOdooRecords('sale.subscription.plan'), getOdooRecords('res.partner'),
    ]);
    const subs = buildSubscriptions({ orders, lines, plans, partners, productName: ODOO_RENTAL_PRODUCT });
    return {
        count: subs.length,
        trailers_covered: subs.reduce((n, s) => n + s.slots, 0),
        customers: new Set(subs.map(s => s.customer_id)).size,
        unclear: subs.filter(s => s.unclear).length,
    };
}

const rentalNow = (r) => (r ? {
    rental_id: r.id, status: r.status, pricing_source: r.pricing_source, rate: r.effective_rate, cycle: r.billing_cycle,
    commitment_term: r.commitment_term, billing_start: r.billing_start, po_number: r.po_number || null,
    backfilled: String(r.notes || '').includes(BACKFILL_NOTE), customer: r.company_name || null,
} : null);

export async function buildLinkReview() {
    const d = await load();
    const result = suggestLinks({ subs: d.subs.filter(s => !s.ended), rows: d.rows, vehicles: d.vehicles, partners: d.partners, sites: d.sites, links: d.links, modelName: ODOO_TRAILER_MODEL });
    const unitByTrailer = new Map(d.rows.filter(r => r.trailer_id != null).map(r => [r.trailer_id, r.unit]));
    const related = relatedCustomers(result.groups);
    for (const g of result.groups) {
        g.related = related.get(g.customer_id) || [];
        g.in_omni = d.companyByPartner.has(g.customer_id);
        for (const t of g.trailers) t.now = rentalNow(d.rentalByTrailer.get(t.trailer_id));
    }
    const problems = linkProblems({ links: d.links, subs: d.subs, rentalsByTrailer: d.rentalByTrailer })
        .map(p => ({ ...p, unit: p.trailer_id != null ? unitByTrailer.get(p.trailer_id) || `#${p.trailer_id}` : null, rental_id: p.trailer_id != null ? d.rentalByTrailer.get(p.trailer_id)?.id ?? null : null }));
    return { ...result, problems, plans_synced: d.plansSynced, unclear: d.subs.filter(s => !s.ended && s.unclear).map(s => ({ name: s.name, customer: s.customer_name, plan: s.plan, unclear: s.unclear })) };
}

// items: [{ trailer_id, line_id }]. Each is checked again here; the screen is not trusted.
export async function confirmLinks(items, actor) {
    const d = await load();
    const review = suggestLinks({ subs: d.subs.filter(s => !s.ended), rows: d.rows, vehicles: d.vehicles, partners: d.partners, sites: d.sites, links: d.links, modelName: ODOO_TRAILER_MODEL });
    const done = [], failed = [];
    const used = new Map();
    for (const g of review.groups) for (const s of g.subs) used.set(s.line_id, s.used - g.trailers.filter(t => t.suggestion?.line_id === s.line_id).length);   // confirmed only

    for (const item of items) {
        const trailerId = Number(item.trailer_id), lineId = Number(item.line_id);
        const group = review.groups.find(g => g.trailers.some(t => t.trailer_id === trailerId));
        const trailer = group?.trailers.find(t => t.trailer_id === trailerId);
        const sub = group?.subs.find(s => s.line_id === lineId);
        const fail = (message) => failed.push({ trailer_id: trailerId, unit: trailer?.unit || null, message });
        try {
            if (!trailer) { fail('Odoo does not show this trailer as leased'); continue; }
            if (!sub) { fail('That subscription belongs to a different customer, or has ended'); continue; }
            if (sub.unclear === 'plan' || sub.unclear === 'price') { fail(`${sub.name}: OMNI can't bill this ${sub.unclear === 'plan' ? 'plan' : 'price'}`); continue; }
            if (trailer.link?.status === 'confirmed' && trailer.link.odoo_line_id === lineId) continue;         // already done
            if (!sub.unclear && (used.get(lineId) || 0) >= sub.slots) { fail(`${sub.name} already has ${sub.slots} trailer${sub.slots === 1 ? '' : 's'} on it`); continue; }
            const company = d.companyByPartner.get(sub.customer_id);
            if (!company) { fail(`${sub.customer_name} is not in OMNI yet. Bring customers in first (Customers and sites).`); continue; }
            const row = d.rows.find(r => r.trailer_id === trailerId);
            const result = await applyOdooLink({
                trailerId, sub, companyId: company.id,
                jobSiteId: row?.site && !row.site.is_hq ? row.site.id : null,
                actor, suggestion: trailer.suggestion || null, backfillNote: BACKFILL_NOTE,
            });
            used.set(lineId, (used.get(lineId) || 0) + 1);
            audit(result.rental_id, result.created ? 'odoo_rental_created' : 'odoo_rental_linked', { odoo_order: sub.name, odoo_line_id: lineId, before: result.before, after: result.after }, actor);
            done.push({ trailer_id: trailerId, unit: trailer.unit, rental_id: result.rental_id, created: result.created });
        } catch (err) {
            fail(err.message);
        }
    }
    return { done, failed };
}

export async function markNoSubscription(trailerId, actor) {
    await setOdooNoSubscription(Number(trailerId), actor);
    insertAuditLog('trailer', Number(trailerId), 'odoo_no_subscription', {}, actor).catch(() => { });
}

// Take the link off: the rental goes back to OMNI's own pricing
export async function unlinkTrailer(trailerId, actor) {
    const before = await removeOdooLink(Number(trailerId));
    if (before?.rental_id) audit(before.rental_id, 'odoo_rental_unlinked', { before }, actor);
    return before;
}

// A confirmed link whose price changed in Odoo: take the new price
export async function acceptPrice(trailerId, actor) {
    const d = await load();
    const link = d.links.find(l => l.trailer_id === Number(trailerId) && l.status === 'confirmed');
    const sub = link && d.subs.find(s => s.line_id === link.odoo_line_id && !s.ended);
    if (!sub || sub.unclear === 'plan' || sub.unclear === 'price') throw new Error('That subscription is no longer live in Odoo');
    const result = await updateOdooRentalPrice(Number(trailerId), sub);
    if (!result) throw new Error('This trailer has no open rental linked to that subscription');
    audit(result.rental_id, 'odoo_rental_price_updated', { odoo_order: sub.name, before: result.before, after: { rate_amount: sub.rate, rate_cycle: sub.cycle } }, actor);
    return result;
}
