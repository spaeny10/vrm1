// ============================================================
// Odoo vs OMNI: where the two fleets disagree.
//
// Pure. Takes OMNI's fleet board rows (one per physical trailer,
// already resolved by the roster) and Odoo's mirrored records, and
// returns a list of differences for a person to settle. It changes
// nothing and decides nothing about a trailer's identity or health.
// ============================================================
import { normalizeUnitName } from '../lib/util.js';
import { isShopName } from './roster.js';
import { m2oId, m2oName, plateToUnit, odooStateInfo, isTrailerVehicle, normalizeCompanyName } from './odooMap.js';
import { locationCheck } from './odooCustomers.js';

export { normalizeCompanyName };

// In the order they matter: money first, then records to fix, then gaps a later sync fills in
export const DIFF_TYPES = {
    leased_no_rental: 'Leased in Odoo, no rental in OMNI',
    rental_not_leased: 'On rent in OMNI, not leased in Odoo',
    customer_differs: 'Different customer',
    location_differs: 'Different place',
    in_odoo_not_registered: 'In Odoo, not in OMNI',
    registered_not_in_odoo: 'In OMNI, not in Odoo',
    duplicate_plate: 'Two Odoo vehicles, one unit',
    unparseable_plate: 'Odoo plate not understood',
    vin_mismatch: 'VIN differs',
    customer_missing: 'No customer in OMNI',
};
const TYPE_ORDER = Object.keys(DIFF_TYPES);

const WITH_CUSTOMER = new Set(['delivered', 'billing', 'called_off']);
const cleanVin = (v) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function odooSide(v, partners) {
    const driver = partners.get(m2oId(v.driver_id));
    // The "driver" may be a contact person; the customer is their company
    const customerId = m2oId(driver?.commercial_partner_id) ?? m2oId(v.driver_id);
    const customer = m2oName(driver?.commercial_partner_id) ?? m2oName(v.driver_id);
    return {
        id: v.id, plate: v.license_plate || null, vin: v.vin_sn || null,
        state: odooStateInfo(m2oName(v.state_id)).label,
        customer_id: customerId, customer: customer || null,
        location: v.location || null,
    };
}

function omniSide(row) {
    return {
        key: row.key, unit: row.unit, trailer_id: row.trailer_id ?? null, site_id: row.site_id ?? null, vin: row.vin || null,
        placement: row.placement, rental_status: row.rental?.status || null,
        site: row.site ? { id: row.site.id, name: row.site.name } : null,
        customer: row.customer?.name || row.rental?.company_name || null,
    };
}

// rows:     OMNI fleet board rows (buildTrailerBoard)
// vehicles: Odoo fleet.vehicle records
// partners: Odoo res.partner records (for the vehicles' customers)
// sites:    OMNI job sites (for their addresses), optional
export function compareFleet({ rows = [], vehicles = [], partners = [], sites = [], modelName = 'BV1305' } = {}) {
    const partnerById = new Map(partners.map(p => [p.id, p]));
    const siteById = new Map(sites.map(s => [s.id, s]));
    const diffs = [];
    const add = (type, unit, odoo, omni) => diffs.push({ type, unit, odoo: odoo || null, omni: omni || null });

    const trailers = vehicles.filter(v => isTrailerVehicle(v, modelName));
    const byState = new Map();
    const byUnit = new Map();
    for (const v of trailers) {
        const info = odooStateInfo(m2oName(v.state_id));
        byState.set(info.label, (byState.get(info.label) || 0) + 1);
        const unit = plateToUnit(v.license_plate);
        if (!unit) { add('unparseable_plate', v.license_plate || v.name || `#${v.id}`, odooSide(v, partnerById)); continue; }
        if (!byUnit.has(unit)) byUnit.set(unit, []);
        byUnit.get(unit).push(v);
    }

    const rowsByUnit = new Map();
    for (const r of rows) {
        const unit = normalizeUnitName(r.unit);
        if (!unit) continue;
        if (!rowsByUnit.has(unit)) rowsByUnit.set(unit, []);
        rowsByUnit.get(unit).push(r);
    }

    let matched = 0, notYetBuilt = 0, soldUnregistered = 0;
    const seenUnits = new Set();
    for (const [unit, list] of byUnit) {
        seenUnits.add(unit);
        if (list.length > 1) {
            // Can't tell which vehicle the OMNI trailer is: link neither
            for (const v of list) add('duplicate_plate', unit, odooSide(v, partnerById), rowsByUnit.get(unit)?.[0] && omniSide(rowsByUnit.get(unit)[0]));
            continue;
        }
        const v = list[0];
        const info = odooStateInfo(m2oName(v.state_id));
        const odoo = odooSide(v, partnerById);
        const mine = rowsByUnit.get(unit) || [];
        if (mine.length === 0) {
            // A trailer still on the build line, or sold, is not expected in OMNI
            if (info.group === 'building') notYetBuilt++;
            else if (info.group === 'sold') soldUnregistered++;
            else add('in_odoo_not_registered', unit, odoo);
            continue;
        }
        matched++;
        const onRent = mine.find(r => r.rental) || null;
        const row = onRent || mine[0];
        const omni = omniSide(row);
        if (info.expectsRental === true && !onRent) add('leased_no_rental', unit, odoo, omni);
        // A reservation is a plan, and a rental awaiting pickup has stopped billing:
        // neither claims the trailer is out earning, so Odoo saying "not leased" agrees
        if (info.expectsRental === false && onRent && WITH_CUSTOMER.has(onRent.rental.status)) add('rental_not_leased', unit, odoo, omni);
        if (odoo.vin && omni.vin && cleanVin(odoo.vin) !== cleanVin(omni.vin)) add('vin_mismatch', unit, odoo, omni);
        // Odoo's location names a different state from the site OMNI has the trailer on
        if (info.expectsRental !== false && row.site && !row.site.is_hq
            && locationCheck(v.location, siteById.get(row.site.id) || row.site) === 'differ') add('location_differs', unit, odoo, omni);
        if (odoo.customer && info.expectsRental !== false) {
            if (!omni.customer) add('customer_missing', unit, odoo, omni);
            else if (normalizeCompanyName(omni.customer) !== normalizeCompanyName(odoo.customer)) add('customer_differs', unit, odoo, omni);
        }
    }

    // Odoo numbers its trailers. When it does, OMNI units that aren't plain
    // numbers (hubs, test rigs, "501N") were never going to be in Odoo's fleet.
    const odooUnits = [...byUnit.keys()];
    const numbered = odooUnits.length > 0 && odooUnits.filter(u => /^\d+$/.test(u)).length / odooUnits.length >= 0.9;
    for (const [unit, mine] of rowsByUnit) {
        if (seenUnits.has(unit)) continue;
        for (const row of mine) {
            const aside = row.placement === 'shop' || isShopName(row.unit) || (numbered && !/^\d+$/.test(unit));
            diffs.push({ type: 'registered_not_in_odoo', unit, odoo: null, omni: omniSide(row), aside });
        }
    }

    const counts = {};
    for (const d of diffs) if (!d.aside) counts[d.type] = (counts[d.type] || 0) + 1;
    diffs.sort((a, b) => (TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type)) || a.unit.localeCompare(b.unit, undefined, { numeric: true }));

    return {
        summary: {
            odoo_trailers: trailers.length,
            omni_trailers: rows.length,
            matched,
            not_yet_built: notYetBuilt,
            sold_unregistered: soldUnregistered,
            aside: diffs.filter(d => d.aside).length,
            by_state: [...byState].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
            counts,
            total: Object.values(counts).reduce((s, n) => s + n, 0),
        },
        differences: diffs,
    };
}
