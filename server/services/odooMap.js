// ============================================================
// Reading Odoo's records: small pure rules, no I/O.
// Odoo is the source for customers, prices and fleet status; these
// helpers turn its fields into the terms OMNI uses.
// ============================================================
import { normalizeUnitName } from '../lib/util.js';

// Company names are typed by hand in both systems: ignore case, punctuation and legal suffixes
export const normalizeCompanyName = (name) => String(name ?? '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\b(inc|incorporated|llc|l l c|co|corp|corporation|company|ltd|lp|llp)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();

// A many2one arrives as [id, "Display name"] or false
export const m2oId = (v) => (Array.isArray(v) && Number.isInteger(v[0]) ? v[0] : null);
export const m2oName = (v) => (Array.isArray(v) && typeof v[1] === 'string' ? v[1] : null);

// Odoo plates are "<2-digit year>-<unit>", sometimes with a note in brackets:
//   "24-504" -> "504"   "25-5011" -> "5011"   "24-509 (Loud Speaker)" -> "509"
// Returns the unit in the same normalized form as normalizeUnitName(), or null
// when the plate doesn't follow the pattern.
export function plateToUnit(plate) {
    const m = /^\s*\d{2}-([^\s(]+)/.exec(String(plate ?? ''));
    if (!m) return null;
    return normalizeUnitName(m[1]) || null;
}

// What an Odoo fleet status means for OMNI.
//   expectsRental: true  = Odoo says a customer is paying for it
//                  false = Odoo says nobody is
//                  null  = says nothing either way (on demo)
//   group: leased | available | building | service | sold | other
const STATE_RULES = [
    [/deployed|leased/i, { group: 'leased', expectsRental: true }],
    [/stand\s*by|ready/i, { group: 'available', expectsRental: false }],
    [/maintenance|repair/i, { group: 'service', expectsRental: false }],
    [/build|production|parts/i, { group: 'building', expectsRental: false }],
    // In this fleet "In Transit" is a chassis on its way to be built, not a delivery
    [/transit/i, { group: 'building', expectsRental: null }],
    [/demo/i, { group: 'other', expectsRental: null }],
];
export function odooStateInfo(name) {
    const label = String(name ?? '').replace(/\s*\[\s*/g, ' (').replace(/\s*\]\s*/g, ')').trim() || 'No status';
    // "Sold [ Not Leased ]" mentions leasing but means the opposite, so test "sold" first
    if (/sold/i.test(label)) return { label, group: 'sold', expectsRental: false };
    for (const [re, info] of STATE_RULES) if (re.test(label)) return { label, ...info };
    return { label, group: 'other', expectsRental: null };
}

// Only trailers are compared. Odoo's fleet also holds trucks and a forklift.
export function isTrailerVehicle(vehicle, modelName = 'BV1305') {
    const model = m2oName(vehicle?.model_id) || '';
    return model.toLowerCase().includes(String(modelName).toLowerCase());
}

// A subscription line that rents a trailer (the same order also carries
// monitoring, delivery and setup lines, which are not rentals)
export function isRentalLine(line, productName = 'BV+ TR1305 Rental') {
    const product = m2oName(line?.product_id) || '';
    return product.toLowerCase().includes(String(productName).toLowerCase().trim());
}

// What the customer actually pays per unit per billing period
export function effectiveRate(priceUnit, discountPct) {
    const price = Number(priceUnit);
    if (!Number.isFinite(price)) return null;
    const discount = Number.isFinite(Number(discountPct)) ? Number(discountPct) : 0;
    return Math.round(price * (1 - discount / 100) * 100) / 100;
}

// Odoo stores descriptions and messages as HTML
export function htmlToText(html) {
    if (!html) return '';
    return String(html)
        .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\s*\/?>/gi, '\n')
        .replace(/<li[^>]*>/gi, '- ')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
        .trim();
}
