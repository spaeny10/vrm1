// ============================================================
// Sites, their subscriptions, and placing trailers: the part that
// reads and writes. The rules are in siteSetup.js.
//
// Everything here is started by a person. Nothing in OMNI calls it
// on a timer.
// ============================================================
import { ODOO_ENABLED, ODOO_TRAILER_MODEL } from '../config.js';
import {
    getOdooRecords, getJobSites, getJobSite, getCompaniesForOdoo, getOdooLinks, getSetting, insertAuditLog,
    getSiteSubscriptions, addSiteSubscription, removeSiteSubscription, placeTrailer, createSiteForSubscription, applySiteSetup,
} from '../db.js';
import { buildTrailerBoard } from './board.js';
import { refreshRoster } from './roster.js';
import { suggestLinks } from './odooMatch.js';
import { planSiteSetup, listOrders, companyFor, SETUP_SETTING } from './siteSetup.js';
import { liveSubscriptions } from './siteSubs.js';

const audit = (type, id, action, details, actor) => insertAuditLog(type, id, action, details, actor).catch(() => { });

export async function setupState() {
    const raw = await getSetting(SETUP_SETTING, null);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return { at: null }; }
}

// What the one-time setup would do right now
export async function buildSitePlan() {
    const [{ subs, partners }, vehicles, sites, rows, links, companies, siteOrders] = await Promise.all([
        liveSubscriptions(), getOdooRecords('fleet.vehicle'), getJobSites(), buildTrailerBoard(), getOdooLinks(), getCompaniesForOdoo(), getSiteSubscriptions(),
    ]);
    const { groups } = suggestLinks({ subs, rows, vehicles, partners, sites, links, modelName: ODOO_TRAILER_MODEL });
    return planSiteSetup({ subs, groups, rows, sites, companies, siteOrders });
}

export async function runSiteSetup(actor) {
    if (!ODOO_ENABLED) throw new Error('Odoo is not connected');
    if (await setupState()) throw new Error('Sites were already set up from Odoo. From here on sites and moves are made by hand.');
    const plan = await buildSitePlan();
    if (!plan.sites.length) throw new Error('Odoo has no live rental subscriptions to make sites from. Run an Odoo sync first.');
    const hq = (await getJobSites()).find(s => s.is_headquarters);
    if (plan.trailers.some(t => t.to === 'hq') && !hq) throw new Error('No site is marked as headquarters');
    const done = await applySiteSetup(plan, { actor, hqId: hq?.id ?? null, setting: SETUP_SETTING });
    await refreshRoster();
    return { done, summary: plan.summary };
}

async function orderFor(orderId) {
    const { subs } = await liveSubscriptions();
    return listOrders(subs).find(o => o.order_id === Number(orderId)) || null;
}

// A person creates a site: from a live subscription that has no site yet
export async function createSite({ order_id, name, address, latitude, longitude }, actor) {
    const order = await orderFor(order_id);
    if (!order) return { error: 'That subscription is not live in Odoo. Sites are made from an active rental subscription.', status: 400 };
    const company = companyFor(order, await getCompaniesForOdoo());
    if (!company) return { error: `${order.customer_name} is not a customer in OMNI yet. Run an Odoo sync so the customer comes over, then create the site.`, status: 409 };
    const siteName = String(name || order.ref || `${order.customer_name} (${order.order_name})`).trim();
    const made = await createSiteForSubscription({
        name: siteName, address: address || order.ship_text || null, latitude, longitude,
        companyId: company.id, orderId: order.order_id, orderName: order.order_name, ref: order.ref, actor,
    });
    if (made?.taken) return { error: `${order.order_name} is already on another site.`, status: 409, site_id: made.taken };
    audit('site', made.site.id, 'site_created', { name: siteName, odoo_order: order.order_name, customer: order.customer_name }, actor);
    await refreshRoster();
    return { site: made.site };
}

export async function attachSubscription(siteId, orderId, actor) {
    const [site, order] = await Promise.all([getJobSite(siteId), orderFor(orderId)]);
    if (!site) return { error: 'Site not found', status: 404 };
    if (site.is_headquarters) return { error: 'The yard does not take a subscription.', status: 400 };
    if (!order) return { error: 'That subscription is not live in Odoo.', status: 400 };
    const row = await addSiteSubscription(site.id, order.order_id, order.order_name, actor);
    if (!row) return { error: `${order.order_name} is already on another site.`, status: 409 };
    audit('site', site.id, 'subscription_added', { odoo_order: order.order_name, ref: order.ref }, actor);
    return { subscription: row };
}

export async function detachSubscription(siteId, orderId, actor) {
    const row = await removeSiteSubscription(Number(siteId), Number(orderId));
    if (!row) return { error: 'That subscription is not on this site.', status: 404 };
    audit('site', Number(siteId), 'subscription_removed', { odoo_order: row.odoo_order_name }, actor);
    return { removed: true };
}

// A person moves a trailer: to a site, to the yard, or to no site (job_site_id null: Site Unknown).
// key: the trailer's board key.
export async function moveTrailer({ key, job_site_id }, actor) {
    const rows = await buildTrailerBoard();
    const row = rows.find(r => r.key === String(key));
    if (!row) return { error: 'Trailer not found', status: 404 };
    const target = job_site_id == null ? null : await getJobSite(Number(job_site_id));
    if (job_site_id != null && !target) return { error: 'Site not found', status: 404 };
    if (target && target.status === 'archived') return { error: `${target.name} is an old site that was put away. Choose a current one.`, status: 400 };
    const siteIds = row.site_ids?.length ? row.site_ids : row.site_id != null ? [row.site_id] : [];
    if (!siteIds.length && row.trailer_id == null) return { error: 'This trailer has nothing to place it by.', status: 400 };
    const done = await placeTrailer({ siteIds, trailerId: row.trailer_id ?? null, jobSiteId: target?.id ?? null, moveRental: !target?.is_headquarters });
    audit('trailer', row.site_id ?? row.trailer_id, 'trailer_moved', { unit: row.unit, before: row.site ? { id: row.site.id, name: row.site.name } : null, after: target ? { id: target.id, name: target.name } : null, rental_moved: done.rental > 0 }, actor);
    await refreshRoster();
    return { moved: true, unit: row.unit, site: target ? { id: target.id, name: target.name } : null, rental_moved: done.rental > 0 };
}

// Trailers on no site (Site Unknown), for the person placing them: what Odoo says about each, and
// the site its subscription is on when a person confirmed one or OMNI has a suggestion.
export async function unknownTrailers() {
    const all = await buildTrailerBoard();
    const rows = all.filter(r => !r.site);
    if (!rows.length) return [];
    const hints = new Map(), odoo = new Map();
    if (ODOO_ENABLED) {
        const [{ subs, partners }, vehicles, sites, links, siteOrders] = await Promise.all([
            liveSubscriptions(), getOdooRecords('fleet.vehicle'), getJobSites(), getOdooLinks(), getSiteSubscriptions(),
        ]);
        const { groups } = suggestLinks({ subs, rows: all, vehicles, partners, sites, links, modelName: ODOO_TRAILER_MODEL });
        const siteById = new Map(sites.map(s => [s.id, s]));
        const siteByOrder = new Map(siteOrders.map(x => [x.odoo_order_id, siteById.get(x.job_site_id)]));
        const nameByOrder = new Map(subs.map(s => [s.order_id, s.name]));
        for (const g of groups) for (const t of g.trailers) {
            odoo.set(t.key, { customer: g.customer_id ? g.customer_name : null, location: t.odoo_location });
            const orderId = t.link?.status === 'confirmed' ? t.link.odoo_order_id : t.suggestion?.order_id;
            const site = orderId != null ? siteByOrder.get(orderId) : null;
            if (site && site.status !== 'archived') hints.set(t.key, { site_id: site.id, site_name: site.name, order_name: nameByOrder.get(orderId) || null, sure: t.link ? 'confirmed' : t.suggestion.confidence });
        }
    }
    return rows.map(r => ({
        key: r.key, unit: r.unit, site_id: r.site_id, health: r.health, on_rent: !!r.rental, online: !!r.online,
        latitude: r.latitude, longitude: r.longitude, last_seen: r.last_seen,
        customer: r.customer?.name || odoo.get(r.key)?.customer || null, odoo_location: odoo.get(r.key)?.location || null,
        hint: hints.get(r.key) || null,
    }));
}
