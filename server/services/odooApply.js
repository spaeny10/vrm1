// ============================================================
// Customers from Odoo: build the plan from the mirror and OMNI's
// records, and carry it out.
//
// Odoo owns company names and addresses and contact details. This
// file never touches rentals or prices, never overwrites a customer
// someone set on a site, and never deletes anything. Every change
// is written to the audit log with what it was before.
// ============================================================
import { ODOO_TRAILER_MODEL } from '../config.js';
import {
    getOdooRecords, getJobSites, getCompaniesForOdoo, getContactsForOdoo,
    createOdooCompany, updateOdooCompany, createOdooContact, updateOdooContact,
    linkTrailerToOdoo, setSiteCompanyIfEmpty, insertAuditLog,
} from '../db.js';
import { buildTrailerBoard } from './board.js';
import { planCustomers, planTrailerLinks, planSiteCustomers } from './odooCustomers.js';

const ACTOR = 'odoo-sync';
const audit = (type, id, action, details, actor = ACTOR) => insertAuditLog(type, id, action, details, actor).catch(() => { });

export async function buildCustomerPlan() {
    const [partners, vehicles, orders, companies, contacts, sites, rows] = await Promise.all([
        getOdooRecords('res.partner'), getOdooRecords('fleet.vehicle'), getOdooRecords('sale.order'),
        getCompaniesForOdoo(), getContactsForOdoo(), getJobSites(), buildTrailerBoard(),
    ]);
    const modelName = ODOO_TRAILER_MODEL;
    const customers = planCustomers({ partners, vehicles, orders, companies, contacts, modelName });
    const trailers = planTrailerLinks({ rows, vehicles, modelName });
    // Site customers are no longer filled in from where trailers stand: a site has the customer of
    // the subscription a person made it from. What is still reported is which sites two customers share.
    const found = planSiteCustomers({ rows, vehicles, partners, sites, modelName });
    const sites_ = { ...found, assign: [] };
    const pending = {
        ...customers.summary,
        trailers_link: trailers.filter(t => t.link).length,
        trailers_vin: trailers.filter(t => t.vin).length,
        sites_assign: sites_.assign.length,
        sites_conflict: sites_.conflicts.length,
    };
    pending.total = pending.companies_create + pending.companies_link + pending.companies_update
        + pending.contacts_create + pending.contacts_link + pending.contacts_update
        + trailers.length + pending.sites_assign;
    return { customers, trailers, sites: sites_, pending, linked_companies: companies.filter(c => c.odoo_partner_id != null).length };
}

// A scheduled run only makes small changes by itself. A big batch (the first load, or
// something gone wrong in Odoo) waits for a person to look at it and press Apply.
export function needsReview(plan) {
    const p = plan.pending;
    const limit = Math.max(10, Math.ceil(plan.linked_companies * 0.2));
    return p.companies_create + p.companies_link > 10 || p.companies_update > limit || p.sites_assign > 10 || p.contacts_create > 25;
}

export async function applyCustomerPlan(plan, { actor = ACTOR } = {}) {
    const done = { companies_created: 0, companies_linked: 0, companies_updated: 0, contacts_created: 0, contacts_linked: 0, contacts_updated: 0, trailers_linked: 0, vins_filled: 0, sites_assigned: 0, errors: [] };
    const fail = (what, err) => done.errors.push({ step: what, message: err.message });
    const companyIdByPartner = new Map();

    for (const c of plan.customers.companies) {
        try {
            if (c.action === 'create') {
                const row = await createOdooCompany(c.partner_id, c.fields);
                companyIdByPartner.set(c.partner_id, row.id);
                audit('company', row.id, 'odoo_company_created', { odoo_partner_id: c.partner_id, name: row.name }, actor);
                done.companies_created++;
                continue;
            }
            companyIdByPartner.set(c.partner_id, c.company_id);
            if (c.action === 'none') continue;
            const before = await updateOdooCompany(c.company_id, c.partner_id, c.fields);
            audit('company', c.company_id, c.action === 'link' ? 'odoo_company_linked' : 'odoo_company_updated', { odoo_partner_id: c.partner_id, before, after: c.fields }, actor);
            if (c.action === 'link') done.companies_linked++; else done.companies_updated++;
        } catch (err) { fail(`customer ${c.fields?.name || c.name || c.partner_id}`, err); }
    }

    for (const c of plan.customers.contacts) {
        try {
            if (c.action === 'none') continue;
            if (c.action === 'create') {
                const companyId = companyIdByPartner.get(c.company_partner_id);
                if (companyId == null) continue;                 // its company could not be made; try again next run
                const row = await createOdooContact(companyId, c.partner_id, c.fields);
                audit('contact', row.id, 'odoo_contact_created', { odoo_partner_id: c.partner_id, name: row.name }, actor);
                done.contacts_created++;
                continue;
            }
            const before = await updateOdooContact(c.contact_id, c.partner_id, c.fields);
            audit('contact', c.contact_id, c.action === 'link' ? 'odoo_contact_linked' : 'odoo_contact_updated', { odoo_partner_id: c.partner_id, before, after: c.fields }, actor);
            if (c.action === 'link') done.contacts_linked++; else done.contacts_updated++;
        } catch (err) { fail(`contact ${c.fields?.name || c.partner_id}`, err); }
    }

    for (const t of plan.trailers) {
        try {
            const changed = await linkTrailerToOdoo(t.trailer_id, t.vehicle_id, t.vin);
            if (!changed) continue;
            audit('trailer', t.trailer_id, 'odoo_trailer_linked', { odoo_vehicle_id: t.vehicle_id, vin_filled: changed.vin_filled ? t.vin : null }, actor);
            if (t.link) done.trailers_linked++;
            if (changed.vin_filled) done.vins_filled++;
        } catch (err) { fail(`trailer ${t.unit}`, err); }
    }

    for (const s of plan.sites.assign) {
        try {
            const companyId = companyIdByPartner.get(s.partner_id);
            if (companyId == null) continue;
            if (await setSiteCompanyIfEmpty(s.site_id, companyId)) {
                audit('job_site', s.site_id, 'odoo_site_customer_set', { company_id: companyId, customer: s.name, trailers: s.units }, actor);
                done.sites_assigned++;
            }
        } catch (err) { fail(`site ${s.site_name}`, err); }
    }
    return done;
}
