// ============================================================
// Job names from Odoo, applied: each site gets the name its
// subscription's Customer Reference gives it, and open requests
// that name a job are put on that job's site.
//
// Works from the mirror. A site's own name is never changed; the
// job name sits beside it. A request is only ever placed once: if a
// person takes the site off again, it stays off.
// ============================================================
import { ODOO_TRAILER_MODEL, ODOO_RENTAL_PRODUCT } from '../config.js';
import {
    getOdooRecords, getJobSites, getCompaniesForOdoo, setSiteOdooJob, getUnplacedTickets, getMarkedOpenTickets, getSiteSubscriptions, getSetting,
    updateTicket, insertTicketMessage, insertAuditLog,
} from '../db.js';
import { buildTrailerBoard } from './board.js';
import { buildSubscriptions } from './odooMatch.js';
import { siteJobs, matchRequestToJob, listJobs } from './odooJobs.js';
import { SETUP_SETTING } from './siteSetup.js';

export const JOB_NAMES_SETTING = 'odoo_job_names';
const SITE_MARK = 'odoo-job-site';
const CUSTOMER_MARK = 'odoo-job-customer';

// Which job each site is, read off the subscriptions people have put on it (no guessing)
export function jobsOnSites(subs, sites, siteOrders) {
    const jobs = listJobs(subs);
    const jobByOrder = new Map(jobs.map(j => [j.order_id, j]));
    const siteById = new Map(sites.map(s => [s.id, s]));
    const bySite = new Map();
    for (const x of siteOrders) {
        const j = jobByOrder.get(x.odoo_order_id), site = siteById.get(x.job_site_id);
        if (!j || !site) continue;
        if (!bySite.has(site.id)) bySite.set(site.id, { site, jobs: [] });
        bySite.get(site.id).jobs.push({ order_id: j.order_id, order_name: j.order_name, ref: j.ref, customer_id: j.customer_id, customer_name: j.customer_name, how: 'site' });
    }
    const placed = new Set([...bySite.values()].flatMap(s => s.jobs.map(j => j.order_id)));
    return {
        sites: [...bySite.values()].map(({ site, jobs: list }) => ({
            site_id: site.id, site_name: site.name, jobs: list,
            job_name: [...new Set(list.map(j => j.ref))].join(' · '), order_names: [...new Set(list.map(j => j.order_name))].join(', '),
        })).sort((a, b) => a.site_name.localeCompare(b.site_name, undefined, { numeric: true })),
        ambiguous: [],
        unplaced: jobs.filter(j => !placed.has(j.order_id)).map(j => ({ order_id: j.order_id, order_name: j.order_name, ref: j.ref, customer_id: j.customer_id, customer_name: j.customer_name, how: null })),
    };
}

// What following Odoo's job names would change right now
export async function buildJobPlan() {
    const [orders, lines, plans, partners, vehicles, sites, rows, companies, tickets, placed, siteOrders, setup] = await Promise.all([
        getOdooRecords('sale.order'), getOdooRecords('sale.order.line'), getOdooRecords('sale.subscription.plan'),
        getOdooRecords('res.partner'), getOdooRecords('fleet.vehicle'),
        getJobSites(), buildTrailerBoard(), getCompaniesForOdoo(), getUnplacedTickets(), getMarkedOpenTickets(SITE_MARK),
        getSiteSubscriptions(), getSetting(SETUP_SETTING, null),
    ]);
    const subs = buildSubscriptions({ orders, lines, plans, partners, productName: ODOO_RENTAL_PRODUCT }).filter(s => !s.ended);
    // Once sites are made from subscriptions a site's name is its own, set by a person: Odoo's
    // reference no longer renames anything, and which job a site is comes from its subscriptions.
    const found = setup ? jobsOnSites(subs, sites, siteOrders) : siteJobs({ subs, rows, vehicles, partners, sites, companies, modelName: ODOO_TRAILER_MODEL });

    const wanted = new Map(found.sites.map(s => [s.site_id, s]));
    const changes = [];
    for (const s of setup ? [] : sites) {
        const w = wanted.get(s.id);
        const name = w?.job_name || null, order = w?.order_names || null;
        if ((s.odoo_job_name || null) !== name || (s.odoo_order_name || null) !== order) {
            changes.push({ site_id: s.id, site_name: s.name, job_name: name, order_names: order, was: s.odoo_job_name || null });
        }
    }

    const sitesByOrder = new Map();
    for (const s of found.sites) for (const j of s.jobs) {
        if (!sitesByOrder.has(j.order_id)) sitesByOrder.set(j.order_id, new Set());
        sitesByOrder.get(j.order_id).add(s.site_id);
    }
    const siteById = new Map(sites.map(s => [s.id, s]));
    const trailersAt = new Map();
    for (const r of rows) if (r.site?.id != null) trailersAt.set(r.site.id, (trailersAt.get(r.site.id) || 0) + 1);
    const companyByPartner = new Map(companies.filter(c => c.odoo_partner_id != null).map(c => [c.odoo_partner_id, c]));
    const requests = [];
    // The job a request names, the site that job is on, and the customer whose job it is
    const resolve = (subject) => {
        const m = matchRequestToJob(subject, subs);
        if (!m) return null;
        // Where the job is. Two jobs that fit equally only count when they are on the same sites
        // a job OMNI has split over several sites goes to the one with the most trailers.
        const sets = m.jobs.map(j => [...(sitesByOrder.get(j.order_id) || [])].sort((a, b) => a - b).join(',')).filter(Boolean);
        // (one of them having no site yet doesn't unsettle it when they are the same customer's)
        const sameCustomer = m.jobs.every(j => j.customer_id === m.jobs[0].customer_id);
        const settled = new Set(sets).size === 1 && (sets.length === m.jobs.length || sameCustomer);
        const places = settled ? sets[0].split(',').map(Number).sort((a, b) => (trailersAt.get(b) || 0) - (trailersAt.get(a) || 0) || a - b) : [];
        const site = places.length ? siteById.get(places[0]) : null;
        const also = places.slice(1).map(id => siteById.get(id)?.name).filter(Boolean);
        const company = companyByPartner.get(m.customer.id) || m.jobs.map(j => companyByPartner.get(j.customer_id)).find(Boolean) || null;
        const job = settled ? m.jobs.find(j => sitesByOrder.has(j.order_id)) : m.jobs.length === 1 ? m.jobs[0] : null;
        return { m, site, also, company, job };
    };
    for (const t of tickets) {
        const marks = new Set(t.marks || []);
        if (marks.has(SITE_MARK)) continue;                 // placed before, and a person has taken the site off since
        const r = resolve(t.subject);
        if (!r) continue;
        const { m, site, also, company, job } = r;
        const base = { ticket_id: t.id, subject: t.subject, updated_at: t.updated_at, customer: m.customer.name, job: job?.ref || null, order_name: job?.order_name || null, how: m.how };
        // The customer is whoever's job it is. A shared site's own customer may be somebody else.
        if (site) requests.push({ ...base, site_id: site.id, site_name: site.name, also, company_id: company?.id ?? site.company_id ?? null });
        else if (company && t.company_id == null && !marks.has(CUSTOMER_MARK)) requests.push({ ...base, site_id: null, site_name: null, company_id: company.id });
    }

    // Requests OMNI placed earlier that are still on that site but carry another customer than the job's
    const corrections = [];
    for (const t of placed) {
        const r = resolve(t.subject);
        if (!r?.site || !r.company || r.site.id !== t.job_site_id || t.company_id === r.company.id) continue;
        corrections.push({ ticket_id: t.id, subject: t.subject, updated_at: t.updated_at, company_id: r.company.id, customer: r.company.name, was: t.company_name || null });
    }

    return {
        sites: found.sites, ambiguous: found.ambiguous, unplaced: found.unplaced,
        changes, requests, corrections,
        pending: { sites: changes.length, requests: requests.length + corrections.length, total: changes.length + requests.length + corrections.length },
    };
}

export async function applyJobPlan(plan, { actor = 'odoo-sync' } = {}) {
    const result = { sites_named: 0, sites_cleared: 0, requests_placed: 0, requests_customer: 0, requests_corrected: 0, errors: [] };
    for (const c of plan.changes) {
        try {
            const before = await setSiteOdooJob(c.site_id, c.job_name, c.order_names);
            if (!before) continue;
            insertAuditLog('job_site', c.site_id, 'odoo_job_name', { before: before.odoo_job_name, after: c.job_name, odoo_orders: c.order_names }, actor).catch(() => { });
            if (c.job_name) result.sites_named++; else result.sites_cleared++;
        } catch (err) { result.errors.push({ step: `site ${c.site_name}`, message: err.message }); }
    }
    for (const r of plan.requests) {
        try {
            const from = r.job ? `the Odoo job "${r.job}"${r.order_name ? ` (${r.order_name})` : ''}` : `the customer named in the subject`;
            const body = r.site_id
                ? `Site set to ${r.site_name} from ${from}.${r.also?.length ? ` OMNI has that job on ${r.also.length + 1} sites (also ${r.also.join(', ')}); this is the one with the most trailers.` : ''} Change the site on this request if that is wrong.`
                : `Customer set to ${r.customer} from ${from}. OMNI doesn't know which site that job is yet.`;
            // The mark goes in first: it is what stops a second run doing this again
            const marked = await insertTicketMessage(r.ticket_id, { external_id: r.site_id ? SITE_MARK : CUSTOMER_MARK, author_role: 'system', internal: true, body });
            if (!marked) continue;
            const patch = { company_id: r.company_id, updated_at: Number(r.updated_at) || Date.now() };   // placing it is not activity
            if (r.site_id) patch.job_site_id = r.site_id;
            if (patch.company_id == null) delete patch.company_id;
            await updateTicket(r.ticket_id, patch);
            insertAuditLog('ticket', r.ticket_id, 'odoo_job_matched', { job: r.job, odoo_order: r.order_name, job_site_id: r.site_id, company_id: r.company_id, how: r.how }, actor).catch(() => { });
            if (r.site_id) result.requests_placed++; else result.requests_customer++;
        } catch (err) { result.errors.push({ step: `request ${r.ticket_id}`, message: err.message }); }
    }
    for (const c of plan.corrections || []) {
        try {
            await updateTicket(c.ticket_id, { company_id: c.company_id, updated_at: Number(c.updated_at) || Date.now() });
            insertAuditLog('ticket', c.ticket_id, 'odoo_job_customer_corrected', { before: c.was, after: c.customer }, actor).catch(() => { });
            result.requests_corrected++;
        } catch (err) { result.errors.push({ step: `request ${c.ticket_id}`, message: err.message }); }
    }
    return result;
}
