// ============================================================
// Customers from Odoo: who the customers and contacts are, which
// Odoo vehicle each OMNI trailer is, and which customer each site
// belongs to.
//
// Pure. Each plan* function compares the Odoo mirror with OMNI's
// records and returns the changes to make; odooApply.js carries
// them out. Odoo owns names, addresses and contact details; OMNI
// keeps notes, site links and portal access.
// ============================================================
import { normalizeUnitName } from '../lib/util.js';
import { m2oId, m2oName, plateToUnit, odooStateInfo, isTrailerVehicle, normalizeCompanyName } from './odooMap.js';

const US_STATES = {
    alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE',
    florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
    louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO',
    montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
    'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI',
    'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA',
    washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};
const ABBRS = new Set(Object.values(US_STATES));
const STATE_NAMES = Object.keys(US_STATES).sort((a, b) => b.length - a.length);   // "west virginia" before "virginia"

// "Kansas (US)" -> "KS"; already-short values pass through
export function stateAbbr(value) {
    if (!value) return null;
    const s = String(value).replace(/\s*\(.*\)\s*$/, '').trim();
    if (!s) return null;
    if (ABBRS.has(s.toUpperCase()) && s.length === 2) return s.toUpperCase();
    return US_STATES[s.toLowerCase()] || s.slice(0, 2).toUpperCase();
}

// The US state a free-text place names, or null when it names none.
// Two-letter codes only count when they are clearly a state: capitals ("Wichita KS"),
// or mixed case right before a ZIP or at the very end ("Austin Tx"). Lower-case
// "in", "or", "ok", "co" are ordinary words.
export function stateInText(text) {
    const s = String(text ?? '');
    if (!s.trim()) return null;
    let found = null, at = -1;
    let lower = s.toLowerCase();
    for (const name of STATE_NAMES) {                      // longest first, so "west virginia" is not also read as "virginia"
        const re = new RegExp(`(^|[^a-z])${name}(?=[^a-z]|$)`, 'g');
        const spans = [];
        let hit;
        while ((hit = re.exec(lower))) {
            const start = hit.index + hit[1].length;
            spans.push(start);
            // "Kansas City" is a city (mostly in Missouri), "Oklahoma City" names its own state
            if (name === 'kansas' && /^\s*city/.test(lower.slice(start + name.length))) continue;
            if (start > at) { at = start; found = US_STATES[name]; }
        }
        for (const start of spans) lower = lower.slice(0, start) + ' '.repeat(name.length) + lower.slice(start + name.length);
    }
    const code = /(^|[\s,.(])([A-Za-z]{2})(?=([\s,.)]|$))/g;
    let m;
    while ((m = code.exec(s))) {
        const raw = m[2];
        if (!ABBRS.has(raw.toUpperCase())) continue;
        const rest = s.slice(m.index + m[0].length);
        const clear = raw === raw.toUpperCase() || /^[\s,.]*(\d{5}(-\d{4})?)?[\s.)]*$/.test(rest) || /^[\s,.]*\d{5}\b/.test(rest);
        if (clear && raw !== raw.toLowerCase() && m.index >= at) { at = m.index; found = raw.toUpperCase(); }
    }
    return found;
}

// Does Odoo's free-text location for a vehicle fit the OMNI site its trailer is on?
//   'agree'   same state, or the site's town is named
//   'differ'  Odoo names a different state
//   'unknown' Odoo's text names no place we can read ("WSU Wilks Stadium")
export function locationCheck(odooLocation, site) {
    if (!odooLocation || !site) return 'unknown';
    const siteState = stateInText(site.name) || stateInText(site.address);
    const there = stateInText(odooLocation);
    if (there && siteState) return there === siteState ? 'agree' : 'differ';
    const town = String(site.name || '').split(',')[0].replace(/\b(county|parish)\b/i, '').replace(/#\d+/, '').trim().toLowerCase();
    if (town.length >= 4 && String(odooLocation).toLowerCase().includes(town)) return 'agree';
    return 'unknown';
}

// ---------- shared: each OMNI trailer's Odoo vehicle ----------
// Only unambiguous pairs: one vehicle and one fleet row for the unit.
export function pairTrailers({ rows = [], vehicles = [], modelName = 'BV1305' }) {
    const byUnit = new Map();
    for (const v of vehicles) {
        if (!isTrailerVehicle(v, modelName)) continue;
        const unit = plateToUnit(v.license_plate);
        if (!unit) continue;
        if (!byUnit.has(unit)) byUnit.set(unit, []);
        byUnit.get(unit).push(v);
    }
    const rowsByUnit = new Map();
    for (const r of rows) {
        const unit = normalizeUnitName(r.unit);
        if (!rowsByUnit.has(unit)) rowsByUnit.set(unit, []);
        rowsByUnit.get(unit).push(r);
    }
    const pairs = [];
    for (const [unit, list] of byUnit) {
        const mine = rowsByUnit.get(unit) || [];
        if (list.length === 1 && mine.length === 1) pairs.push({ unit, vehicle: list[0], row: mine[0] });
    }
    return pairs;
}

// The company behind a vehicle's "driver" or an order's customer.
// Odoo's own answer is the commercial partner. One repair on top: a stand-alone contact
// typed as "Some Company, Inc., Jane Smith" belongs to that company when it exists.
// Returns a function: partner reference -> { id, name, person: { id, name } | null } | null
export function customerResolver(partners = []) {
    const partnerById = new Map(partners.map(p => [p.id, p]));
    const companyByName = new Map();
    for (const p of partners) if (p.is_company && p.name) companyByName.set(normalizeCompanyName(p.name), p);
    return (partnerRef) => {
        const refId = m2oId(partnerRef);
        if (refId == null) return null;
        const p = partnerById.get(refId);
        const id = m2oId(p?.commercial_partner_id) ?? refId;
        const name = m2oName(p?.commercial_partner_id) ?? p?.name ?? m2oName(partnerRef);
        if (p && !p.is_company && id === p.id && !m2oId(p.parent_id) && String(p.name || '').includes(', ')) {
            const cut = p.name.lastIndexOf(', ');
            const company = companyByName.get(normalizeCompanyName(p.name.slice(0, cut)));
            if (company && company.id !== p.id) return { id: company.id, name: company.name, person: { id: p.id, name: p.name.slice(cut + 2).trim() } };
        }
        return { id, name, person: p && !p.is_company && id !== p.id ? { id: p.id, name: p.name } : null };
    };
}

const clean = (v) => { const s = String(v ?? '').trim(); return s && s !== 'false' ? s : null; };
const sameText = (a, b) => (clean(a) || '') === (clean(b) || '');

// ---------- customers and contacts ----------
// partners: Odoo res.partner mirror     vehicles / orders: Odoo mirror
// companies / contacts: OMNI rows (with odoo_partner_id)
export function planCustomers({ partners = [], vehicles = [], orders = [], companies = [], contacts = [], modelName = 'BV1305' }) {
    const partnerById = new Map(partners.map(p => [p.id, p]));
    const wanted = new Map();     // commercial partner id -> partner record
    const people = new Map();     // person partner id -> commercial partner id
    const customerOf = customerResolver(partners);
    const personName = new Map();   // person partner id -> name, when it differs from the record's
    const note = (ref) => {
        const c = customerOf(ref);
        if (!c || !partnerById.has(c.id)) return;
        wanted.set(c.id, partnerById.get(c.id));
        const p = c.person && partnerById.get(c.person.id);
        if (p && (clean(p.email) || clean(p.phone))) { people.set(p.id, c.id); personName.set(p.id, c.person.name); }
    };
    for (const v of vehicles) if (isTrailerVehicle(v, modelName) && odooStateInfo(m2oName(v.state_id)).expectsRental !== false) note(v.driver_id);
    for (const o of orders) note(o.partner_id);

    const taken = new Set(companies.map(c => c.name));
    const byPartner = new Map(companies.filter(c => c.odoo_partner_id != null).map(c => [c.odoo_partner_id, c]));
    const unlinkedByName = new Map();
    for (const c of companies) if (c.odoo_partner_id == null) unlinkedByName.set(normalizeCompanyName(c.name), c);

    const companyPlan = [];
    for (const [pid, p] of [...wanted].sort((a, b) => a[1].name.localeCompare(b[1].name))) {
        const fields = { name: clean(p.name), address: clean(p.street), city: clean(p.city), state: stateAbbr(m2oName(p.state_id)), zip: clean(p.zip) };
        if (!fields.name) continue;
        let mine = byPartner.get(pid);
        let action = 'none';
        if (!mine) {
            mine = unlinkedByName.get(normalizeCompanyName(fields.name));
            if (mine) { action = 'link'; unlinkedByName.delete(normalizeCompanyName(mine.name)); }
        }
        if (!mine) {
            // Company names are unique in OMNI; two Odoo companies can share one
            let name = fields.name;
            if (taken.has(name)) name = fields.city && !taken.has(`${name} (${fields.city})`) ? `${name} (${fields.city})` : `${name} (Odoo ${pid})`;
            taken.add(name);
            companyPlan.push({ action: 'create', partner_id: pid, company_id: null, fields: { ...fields, name } });
            continue;
        }
        const changes = {};
        for (const k of ['name', 'address', 'city', 'state', 'zip']) {
            if (sameText(mine[k], fields[k])) continue;
            // Renaming onto another company's name would break the unique index: leave the name alone
            if (k === 'name' && taken.has(fields.name)) continue;
            changes[k] = fields[k];
        }
        if (changes.name) { taken.delete(mine.name); taken.add(changes.name); }
        if (action === 'none' && Object.keys(changes).length) action = 'update';
        companyPlan.push({ action, partner_id: pid, company_id: mine.id, fields: changes, name: changes.name || mine.name });
    }

    const companyIdByPartner = new Map(companyPlan.filter(c => c.company_id != null).map(c => [c.partner_id, c.company_id]));
    const contactByPartner = new Map(contacts.filter(c => c.odoo_partner_id != null).map(c => [c.odoo_partner_id, c]));
    const contactPlan = [];
    for (const [personId, companyPartnerId] of people) {
        const p = partnerById.get(personId);
        const fields = { name: clean(personName.get(personId) ?? p.name), title: clean(p.function), phone: clean(p.phone), email: clean(p.email)?.toLowerCase() || null };
        if (!fields.name) continue;
        const companyId = companyIdByPartner.get(companyPartnerId) ?? null;
        let mine = contactByPartner.get(personId);
        let action = 'none';
        if (!mine && companyId != null) {
            mine = contacts.find(c => c.company_id === companyId && c.odoo_partner_id == null
                && ((fields.email && String(c.email || '').toLowerCase() === fields.email) || String(c.name || '').trim().toLowerCase() === fields.name.toLowerCase()));
            if (mine) action = 'link';
        }
        if (!mine) { contactPlan.push({ action: 'create', partner_id: personId, company_partner_id: companyPartnerId, contact_id: null, fields }); continue; }
        const changes = {};
        for (const k of ['name', 'title', 'phone', 'email']) if (!sameText(mine[k], fields[k])) changes[k] = fields[k];
        if (action === 'none' && Object.keys(changes).length) action = 'update';
        contactPlan.push({ action, partner_id: personId, company_partner_id: companyPartnerId, contact_id: mine.id, fields: changes });
    }

    const count = (list, a) => list.filter(x => x.action === a).length;
    return {
        companies: companyPlan,
        contacts: contactPlan,
        summary: {
            customers: wanted.size,
            companies_create: count(companyPlan, 'create'), companies_link: count(companyPlan, 'link'), companies_update: count(companyPlan, 'update'),
            contacts_create: count(contactPlan, 'create'), contacts_link: count(contactPlan, 'link'), contacts_update: count(contactPlan, 'update'),
        },
    };
}

// ---------- trailers ----------
// Tie each registry row to its Odoo vehicle, and take Odoo's VIN where OMNI has none
export function planTrailerLinks({ rows = [], vehicles = [], modelName = 'BV1305' }) {
    const out = [];
    for (const { unit, vehicle, row } of pairTrailers({ rows, vehicles, modelName })) {
        if (row.trailer_id == null) continue;                 // not in the registry yet: the roster registers it first
        const link = row.odoo_vehicle_id !== vehicle.id;
        const vin = !clean(row.vin) && clean(vehicle.vin_sn) ? clean(vehicle.vin_sn) : null;
        if (link || vin) out.push({ unit, trailer_id: row.trailer_id, vehicle_id: vehicle.id, link, vin });
    }
    return out;
}

// ---------- sites ----------
// A site with no customer takes the customer of the trailers Odoo says are leased there,
// when they all agree. A trailer whose Odoo location names a different state from the site
// it is on doesn't vote: one of the two systems has it in the wrong place.
// sites: OMNI job sites [{ id, name, address, is_headquarters, company_id }]
export function planSiteCustomers({ rows = [], vehicles = [], partners = [], sites = [], modelName = 'BV1305' }) {
    const customerOf = customerResolver(partners);
    const siteById = new Map(sites.map(s => [s.id, s]));
    const votes = new Map();      // site id -> Map(partner id -> { name, units })
    const misplaced = [];
    for (const { vehicle, row } of pairTrailers({ rows, vehicles, modelName })) {
        const site = row.site ? siteById.get(row.site.id) : null;
        if (!site || site.is_headquarters) continue;
        if (odooStateInfo(m2oName(vehicle.state_id)).expectsRental === false) continue;
        const customer = customerOf(vehicle.driver_id);
        if (!customer) continue;
        if (locationCheck(vehicle.location, site) === 'differ') { misplaced.push({ unit: row.unit, site_id: site.id, site_name: site.name, odoo_location: vehicle.location, customer: customer.name }); continue; }
        if (!votes.has(site.id)) votes.set(site.id, new Map());
        const m = votes.get(site.id);
        if (!m.has(customer.id)) m.set(customer.id, { partner_id: customer.id, name: customer.name, units: [] });
        m.get(customer.id).units.push(row.unit);
    }
    const assign = [], conflicts = [];
    for (const [siteId, m] of votes) {
        const site = siteById.get(siteId);
        if (site.company_id != null) continue;                // never overwrite a customer someone set
        const options = [...m.values()].sort((a, b) => b.units.length - a.units.length);
        if (options.length === 1) assign.push({ site_id: siteId, site_name: site.name, ...options[0] });
        else conflicts.push({ site_id: siteId, site_name: site.name, options });
    }
    const byName = (a, b) => a.site_name.localeCompare(b.site_name, undefined, { numeric: true });
    return { assign: assign.sort(byName), conflicts: conflicts.sort(byName), misplaced };
}
