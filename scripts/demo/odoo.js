// ============================================================
// Fake Odoo for the demo stack: the same records Odoo's JSON-2 API
// would return for the demo fleet, with the kinds of disagreement a
// real ERP has with the fleet system.
//
// Read-only on purpose. Any method other than search_read / read /
// search_count is refused loudly, which proves the app never tries
// to write to Odoo.
//
// Point the app at it with:
//   ODOO_URL=http://localhost:4010  ODOO_API_KEY=demo
// Failure switches (set on the simulator):
//   SIM_ODOO_FAIL=401   every call is refused, like an expired key
//   SIM_ODOO_FAIL=500   every call errors
// ============================================================
import { TRAILERS, COMPANIES, siteByKey } from './fleet.js'

const KEY = process.env.SIM_ODOO_KEY || 'demo'
const STAMP = '2026-11-20 15:00:00'

const STATES = {
    leased: [9, 'Deployed [ Leased ]'], standby: [8, 'Stand by for Deployment'], sold: [10, 'Sold [ Not Leased ]'],
    build: [3, 'Next to Build'], transit: [1, 'In Transit'], maint: [5, 'Unscheduled Maintenance'], demo: [7, 'On Demo'], company: [11, 'Company Vehicles'],
}
const MODEL = [3, 'BigView/BV1305']
const PLANS = { monthly: [1, 'Monthly Service'], d28: [2, '28 Day service'], yearly: [5, 'Yearly Service'] }
const RENTAL = [70, 'BV+ TR1305 Rental ']
const MONITORING = [71, 'BV+ Video Monitoring']
const ALARM = [72, 'MO PBC Cellular Alarm Monitoring / Mobile App']

// ---------- customers ----------
// Each company, plus the person at that company Odoo names on vehicles and orders
const partners = []
const companyId = {}
const contactId = {}
COMPANIES.forEach((c, i) => {
    companyId[c.key] = 500 + i
    contactId[c.key] = 600 + i
    // Odoo spells some names differently from OMNI
    const name = c.key === 'acme' ? 'ACME CONSTRUCTION, INC.' : c.key === 'skyline' ? 'Skyline Builders LLC' : c.name
    partners.push({ id: 500 + i, name, is_company: true, parent_id: false, commercial_partner_id: [500 + i, name], email: false, phone: false, street: '100 Main St', city: c.city, state_id: [1, c.state], zip: '00000', function: false, write_date: STAMP })
    partners.push({ id: 600 + i, name: c.contact.name, is_company: false, parent_id: [500 + i, name], commercial_partner_id: [500 + i, name], email: c.contact.email, phone: c.contact.phone, street: false, city: c.city, state_id: [1, c.state], zip: false, function: c.contact.title, write_date: STAMP })
})
// A customer of the other business line; must never show up in OMNI
partners.push({ id: 590, name: 'Hope Church', is_company: true, parent_id: false, commercial_partner_id: [590, 'Hope Church'], email: 'office@hopechurch.example', phone: false, street: false, city: 'Wichita', state_id: [1, 'KS'], zip: false, function: false, write_date: STAMP })

const company = (key) => [companyId[key], partners.find(p => p.id === companyId[key]).name]
const contact = (key) => [contactId[key], `${partners.find(p => p.id === companyId[key]).name}, ${partners.find(p => p.id === contactId[key]).name}`]

// ---------- fleet ----------
// What Odoo says differently from OMNI, by unit
const OVERRIDE = {
    'BV-116': { state: STATES.standby },                       // billing in OMNI, stand-by in Odoo
    'BV-113': { state: STATES.sold },                          // billing in OMNI, sold in Odoo
    'BV-119': { state: STATES.leased, driver: 'desert' },      // leased in Odoo, no rental in OMNI
    'BV-202': { state: STATES.leased, driver: 'heartland' },   // leased, on a site with no customer in OMNI
    'BV-111': { driver: 'acme' },                              // a different customer from OMNI's
    'BV-109': { suffix: ' (Loud Speaker)' },
    'BV-106': { person: true },                                // the "driver" is a person, not the company
    'BV-123': { state: STATES.demo },
    'BV-207': { state: STATES.maint },
}
// Shop, test and replaced units are not in Odoo's fleet at all
const NOT_IN_ODOO = /BAD|RMA|tester|BV-208|BV-211|BV-124/i

const vehicles = []
let vid = 2000
for (const t of TRAILERS) {
    if (t.duplicate || NOT_IN_ODOO.test(t.unit)) continue
    const o = OVERRIDE[t.unit] || {}
    const site = siteByKey(t.site)
    const rented = ['billing', 'called_off', 'delivered'].includes(t.rental)
    const state = o.state || (rented ? STATES.leased : STATES.standby)
    const owner = o.driver || site?.company || null
    const driver = owner && state !== STATES.standby ? (o.person ? contact(owner) : company(owner)) : false
    vehicles.push({
        id: vid++, name: `BigView/BV1305/25-${t.unit}`, license_plate: `25-${t.unit}${o.suffix || ''}`,
        // Odoo has the VIN for about half the fleet; one was typed wrong
        vin_sn: t.seed > 0.4 ? (t.unit === 'BV-114' ? '1BV1305-TYPO' : `1bv1305 ${String(t.vrmId).slice(-5)}`) : false,
        driver_id: driver, model_id: MODEL, state_id: state,
        location: site ? (site.hq ? 'Jet stream HQ' : `${site.name} - ${site.address}`) : false,
        active: true, write_date: STAMP,
    })
}
// In Odoo but unknown to OMNI
vehicles.push({ id: vid++, name: 'BigView/BV1305/25-BV-301', license_plate: '25-BV-301', vin_sn: false, driver_id: company('summit'), model_id: MODEL, state_id: STATES.leased, location: 'Permian Basin Pad 9', active: true, write_date: STAMP })
vehicles.push({ id: vid++, name: 'BigView/BV1305/25-BV-350', license_plate: '25-BV-350', vin_sn: false, driver_id: false, model_id: MODEL, state_id: STATES.sold, location: false, active: true, write_date: STAMP })
for (const n of [401, 402, 403]) vehicles.push({ id: vid++, name: `25-BV-${n}: BigView/BV1305`, license_plate: `25-BV-${n}`, vin_sn: false, driver_id: false, model_id: MODEL, state_id: n === 403 ? STATES.transit : STATES.build, location: 'Jet stream HQ', active: true, write_date: STAMP })
// Records a person would have to fix in Odoo
vehicles.push({ id: vid++, name: 'BigView/BV1305/TBD', license_plate: 'TBD', vin_sn: false, driver_id: false, model_id: MODEL, state_id: STATES.standby, location: 'Jet stream HQ', active: true, write_date: STAMP })
vehicles.push({ id: vid++, name: 'BigView/BV1305/24-BV-122', license_plate: '24-BV-122', vin_sn: false, driver_id: false, model_id: MODEL, state_id: STATES.standby, location: 'Jet stream HQ', active: true, write_date: STAMP })
// A truck: in Odoo's fleet, nothing to do with OMNI
vehicles.push({ id: vid++, name: 'Ford/F-150/KS 123 ABC', license_plate: 'KS 123 ABC', vin_sn: '1FTFW1E50NFA00001', driver_id: false, model_id: [9, 'Ford/F-150'], state_id: STATES.company, location: 'Jet stream HQ', active: true, write_date: STAMP })

// ---------- subscriptions ----------
// One per customer job. Lines never say which trailers they cover.
const orders = []
const lines = []
let oid = 7000, lid = 9000
function subscription({ owner, site, plan, qty, discount = 0, ref, price = 1975, state = '3_progress', alarmOnly = false, person = false }) {
    const id = oid++
    const lineIds = []
    const add = (product, q, p, d) => { lines.push({ id: lid, order_id: [id, `SO0${id}`], product_id: product, name: product[1], product_uom_qty: q, price_unit: p, discount: d, write_date: STAMP }); lineIds.push(lid++) }
    if (alarmOnly) add(ALARM, 1, 49.95, 0)
    else { add(RENTAL, qty, price, discount); add(MONITORING, qty, 350, 0) }
    orders.push({
        id, name: `SO0${id}`, is_subscription: true, subscription_state: state,
        partner_id: alarmOnly ? [590, 'Hope Church'] : (person ? contact(owner) : company(owner)),
        partner_shipping_id: alarmOnly ? [590, 'Hope Church'] : company(owner),
        plan_id: plan, start_date: '2026-06-01', next_invoice_date: '2026-12-01', end_date: false,
        client_order_ref: ref ?? (site ? `${siteByKey(site).name}` : false), order_line: lineIds, write_date: STAMP,
    })
}
const billingAt = (site) => TRAILERS.filter(t => t.site === site && ['billing', 'called_off', 'delivered'].includes(t.rental) && !t.duplicate).length
subscription({ owner: 'acme', site: 'dallas', plan: PLANS.yearly, qty: billingAt('dallas'), discount: 10, price: 23700 })
subscription({ owner: 'acme', site: 'fortworth', plan: PLANS.d28, qty: billingAt('fortworth'), discount: 15 })   // second job for the same customer
subscription({ owner: 'skyline', site: 'dtc', plan: PLANS.monthly, qty: billingAt('dtc'), person: true })
subscription({ owner: 'skyline', site: 'aurora', plan: PLANS.d28, qty: billingAt('aurora'), discount: 25, ref: 'PO 4471 - Aurora Logistics' })
subscription({ owner: 'summit', site: 'permian', plan: PLANS.yearly, qty: billingAt('permian') + 1, discount: 50, price: 23700 })  // pays for one more than OMNI knows
subscription({ owner: 'heartland', site: 'okc', plan: PLANS.monthly, qty: billingAt('okc') })
subscription({ owner: 'desert', site: 'phoenix', plan: PLANS.monthly, qty: billingAt('phoenix'), discount: 36.709 })
subscription({ owner: 'desert', site: 'phoenix', plan: PLANS.monthly, qty: 2, state: '6_churn', ref: 'Phoenix phase 1 (ended)' })  // ended: not live
subscription({ alarmOnly: true, plan: PLANS.monthly })                                                                   // the other business line

export const ODOO_DATA = {
    'fleet.vehicle': vehicles,
    'res.partner': partners,
    'sale.order': orders,
    'sale.order.line': lines,
}
// Which model a many2one field points at, for dotted paths such as order_id.subscription_state
const RELATED = { order_id: 'sale.order', partner_id: 'res.partner', driver_id: 'res.partner' }

function valueAt(record, path) {
    const [field, ...rest] = path.split('.')
    let v = record[field]
    if (rest.length === 0) return v
    if (!Array.isArray(v)) return undefined
    if (rest[0] === 'name' && !RELATED[field]) return v[1]
    const related = (ODOO_DATA[RELATED[field]] || []).find(r => r.id === v[0])
    return related ? valueAt(related, rest.join('.')) : (rest[0] === 'name' ? v[1] : undefined)
}

function matches(record, [path, op, want]) {
    let have = valueAt(record, path)
    if (Array.isArray(have) && typeof have[0] === 'number' && typeof have[1] === 'string') have = have[0]   // many2one compares by id
    switch (op) {
        case '=': return have === want
        case '!=': return have !== want
        case '>': return have > want
        case '>=': return have >= want
        case 'in': return Array.isArray(want) && want.includes(have)
        case 'ilike': return String(have ?? '').toLowerCase().includes(String(want).toLowerCase().replace(/%/g, ''))
        default: throw new Error(`fake Odoo: operator ${op} is not supported`)
    }
}

const project = (record, fields) => (fields?.length ? Object.fromEntries([['id', record.id], ...fields.filter(f => f in record).map(f => [f, record[f]])]) : record)

export function registerFakeOdoo(app, express) {
    app.post('/json/2/:model/:method', express.json(), (req, res) => {
        const { model, method } = req.params
        const fail = process.env.SIM_ODOO_FAIL
        if (fail === '500') return res.status(500).json({ name: 'builtins.Exception', message: 'Simulated Odoo outage', arguments: ['Simulated Odoo outage'] })
        if (fail === '401' || req.get('authorization') !== `bearer ${KEY}`) {
            return res.status(401).json({ name: 'werkzeug.exceptions.Unauthorized', message: 'Invalid apikey', arguments: ['Invalid apikey'] })
        }
        const data = ODOO_DATA[model]
        if (!data) return res.status(404).json({ name: 'builtins.KeyError', message: `Model ${model} is not in the fake Odoo`, arguments: [model] })
        const { domain = [], fields = [], ids = [], limit, order } = req.body || {}
        try {
            if (method === 'search_read' || method === 'search_count') {
                let found = data.filter(r => domain.every(d => matches(r, d)))
                if (method === 'search_count') return res.json(found.length)
                if (order === 'id') found = [...found].sort((a, b) => a.id - b.id)
                if (limit) found = found.slice(0, limit)
                return res.json(found.map(r => project(r, fields)))
            }
            if (method === 'read') return res.json(data.filter(r => ids.includes(r.id)).map(r => project(r, fields)))
        } catch (err) {
            return res.status(400).json({ name: 'builtins.ValueError', message: err.message, arguments: [err.message] })
        }
        // The app must never write to Odoo
        console.error(`!!! fake Odoo: REFUSED write attempt ${model}.${method}`)
        res.status(405).json({ name: 'odoo.exceptions.AccessError', message: `${method} is not allowed: this Odoo is read-only for OMNI`, arguments: [method] })
    })

    // Change a record the way a person editing Odoo would (demo only)
    app.post('/sim/odoo/patch', express.json(), (req, res) => {
        const { model, id, values } = req.body || {}
        const record = (ODOO_DATA[model] || []).find(r => r.id === id)
        if (!record) return res.status(404).json({ error: 'no such record' })
        Object.assign(record, values, { write_date: new Date().toISOString().slice(0, 19).replace('T', ' ') })
        res.json({ ok: true, record })
    })
}
