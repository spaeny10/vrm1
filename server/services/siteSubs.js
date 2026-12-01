// ============================================================
// Which Odoo subscriptions each site carries, as Odoo has them now.
// Read only. (Apart from sites.js so the fleet board can use it.)
// ============================================================
import { ODOO_ENABLED, ODOO_RENTAL_PRODUCT } from '../config.js';
import { getOdooRecords, getSiteSubscriptions } from '../db.js';
import { buildSubscriptions } from './odooMatch.js';
import { listOrders, subscriptionState } from './siteSetup.js';

export async function liveSubscriptions() {
    const [orders, lines, plans, partners] = await Promise.all([
        getOdooRecords('sale.order'), getOdooRecords('sale.order.line'), getOdooRecords('sale.subscription.plan'), getOdooRecords('res.partner'),
    ]);
    return { subs: buildSubscriptions({ orders, lines, plans, partners, productName: ODOO_RENTAL_PRODUCT }).filter(s => !s.ended), partners };
}

// Each site's subscriptions: Map(siteId -> { state, slots, subscriptions: [...] }), and the live
// orders that are on no site yet.
export async function siteSubscriptions() {
    if (!ODOO_ENABLED) return { bySite: new Map(), free: [], enabled: false };
    const [{ subs }, onSites] = await Promise.all([liveSubscriptions(), getSiteSubscriptions()]);
    const orders = listOrders(subs);
    const live = new Map(orders.map(o => [o.order_id, o]));
    const bySite = new Map();
    for (const x of onSites) {
        if (!bySite.has(x.job_site_id)) bySite.set(x.job_site_id, []);
        const o = live.get(x.odoo_order_id);
        bySite.get(x.job_site_id).push({
            order_id: x.odoo_order_id, order_name: o?.order_name || x.odoo_order_name, live: !!o,
            ref: o?.ref || null, customer_name: o?.customer_name || null, slots: o?.slots ?? null, plan: o?.plan || null,
        });
    }
    const liveIds = new Set(live.keys());
    const out = new Map();
    for (const [siteId, list] of bySite) {
        out.set(siteId, {
            state: subscriptionState(list.map(s => ({ odoo_order_id: s.order_id })), liveIds),
            slots: list.filter(s => s.live).reduce((n, s) => n + (s.slots || 0), 0),
            subscriptions: list,
        });
    }
    const placed = new Set(onSites.map(x => x.odoo_order_id));
    return { bySite: out, free: orders.filter(o => !placed.has(o.order_id)), enabled: true };
}
