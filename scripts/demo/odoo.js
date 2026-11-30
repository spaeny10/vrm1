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
const PLAN_RECORDS = [
    { id: 1, name: 'Monthly Service', billing_period_value: 1, billing_period_unit: 'month', write_date: STAMP },
    { id: 2, name: '28 Day service', billing_period_value: 4, billing_period_unit: 'week', write_date: STAMP },
    { id: 5, name: 'Yearly Service', billing_period_value: 1, billing_period_unit: 'year', write_date: STAMP },
]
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
    partners.push({ id: 500 + i, name, is_company: true, type: 'contact', parent_id: false, commercial_partner_id: [500 + i, name], email: false, phone: false, street: '100 Main St', city: c.city, state_id: [1, c.state], zip: '00000', function: false, write_date: STAMP })
    partners.push({ id: 600 + i, name: c.contact.name, is_company: false, type: 'contact', parent_id: [500 + i, name], commercial_partner_id: [500 + i, name], email: c.contact.email, phone: c.contact.phone, street: false, city: c.city, state_id: [1, c.state], zip: false, function: c.contact.title, write_date: STAMP })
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
    // Leased, but Odoo has it in another state from the site OMNI's GPS puts it on
    'BV-204': { state: STATES.leased, driver: 'summit', location: '1861 W Casino Dr, Laughlin, NV 89029' },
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
        location: o.location || (site ? (site.hq ? 'Jet stream HQ' : `${site.name} - ${site.address}`) : false),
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
subscription({ owner: 'acme', site: 'dallas', plan: PLANS.yearly, qty: billingAt('dallas') * 12, discount: 10 })   // yearly: 12 per trailer
subscription({ owner: 'acme', site: 'fortworth', plan: PLANS.d28, qty: billingAt('fortworth'), discount: 15 })   // second job for the same customer
subscription({ owner: 'skyline', site: 'dtc', plan: PLANS.monthly, qty: billingAt('dtc'), person: true })
subscription({ owner: 'skyline', site: 'aurora', plan: PLANS.d28, qty: billingAt('aurora'), discount: 25, ref: 'PO 4471 - Aurora Logistics' })
subscription({ owner: 'summit', site: 'permian', plan: PLANS.monthly, qty: billingAt('permian') + 1, discount: 50 })  // pays for one more than OMNI knows
subscription({ owner: 'heartland', site: 'okc', plan: PLANS.monthly, qty: billingAt('okc') })
subscription({ owner: 'desert', site: 'phoenix', plan: PLANS.monthly, qty: billingAt('phoenix'), discount: 36.709 })
subscription({ owner: 'desert', site: 'phoenix', plan: PLANS.monthly, qty: 2, state: '6_churn', ref: 'Phoenix phase 1 (ended)' })  // ended: not live
subscription({ alarmOnly: true, plan: PLANS.monthly })                                                                   // the other business line

// ---------- help desk ----------
const STAGES = [
    { id: 10, name: 'New - Pending Assigned', fold: false },
    { id: 41, name: 'Pending Customer - Stops SLA', fold: false },
    { id: 44, name: 'In Progress', fold: false },
    { id: 30, name: 'On Hold', fold: false },
    { id: 13, name: 'Resolved - Ready to review', fold: true },
    { id: 57, name: 'Closed', fold: true },
]
const stage = (id) => [id, STAGES.find(x => x.id === id).name]
const TEAM = { ops: [25, 'BIGView Technical Operations & Monitoring'], bigview: [14, 'BigView'], other: [3, 'Technical Support'] }
// Odoo's own users. Riley also has an OMNI login; Aaron does not.
const odooUsers = [
    { id: 30, name: 'Riley Technical Manager', login: 'riley@bigview.example', email: 'riley@bigview.example', share: false, write_date: STAMP },
    { id: 31, name: 'Aaron Hubbard', login: 'ahubbard@bigview.example', email: 'ahubbard@bigview.example', share: false, write_date: STAMP },
    // A customer's portal login is an Odoo user too, but not one of ours
    { id: 90, name: 'Dana Ruiz', login: 'dana.ruiz@acme-construction.example', email: 'dana.ruiz@acme-construction.example', share: true, write_date: STAMP },
]
const helpTickets = []
const mailMessages = []
let mid = 50000
function helpTicket({ id, name, team = TEAM.ops, stageId = 10, user = false, owner = null, priority = '0', description, key = false, created = '2026-11-27 15:00:00', creator = [1, 'OdooBot'], thread = [] }) {
    const person = owner && partners.find(x => x.id === contactId[owner])
    helpTickets.push({
        id, name, team_id: team, stage_id: stage(stageId), user_id: user, priority, description, x_triage_incident_key: key,
        partner_id: person ? contact(owner) : false, partner_name: person ? person.name : false, partner_email: person ? person.email : false, partner_phone: person ? person.phone : false,
        create_date: created, create_uid: creator, close_date: false, write_date: STAMP,
    })
    for (const m of thread) {
        mailMessages.push({
            id: mid++, model: 'helpdesk.ticket', res_id: id, date: m.date, email_from: m.from, author_id: false,
            message_type: m.type || 'email', subtype_id: m.note ? [2, 'Note'] : [1, 'Discussions'], is_internal: !!m.note,
            body: m.body, attachment_ids: m.attachments || [], write_date: STAMP,
        })
    }
}
const RILEY = '"Riley Technical Manager" <riley@bigview.example>'
const DANA = '"Dana Ruiz" <dana.ruiz@acme-construction.example>'
// A customer's email thread, with the quoted history every reply drags along
helpTicket({
    id: 20443, name: 'Dallas Substation - cameras unreachable (BV-101, BV-102)', owner: 'acme', user: [30, 'Riley Technical Manager'],
    description: '<p>Good afternoon! We are unable to connect to the cameras on this site. Can you look into it?</p>',
    thread: [
        { date: '2026-11-27 15:00:00', from: DANA, body: '<p>Good afternoon! We are unable to connect to the cameras on this site. Can you look into it?</p>' },
        { date: '2026-11-27 15:00:05', from: '"OdooBot" <odoobot@example.com>', type: 'auto_comment', body: '<p>Dear Dana Ruiz, your request has been received.</p>' },
        { date: '2026-11-28 14:24:00', from: RILEY, body: '<p>Hi Dana,</p><p>Is it only the cameras on BV-102?</p><blockquote><p>Good afternoon! We are unable to connect…</p></blockquote>' },
        { date: '2026-11-29 11:09:00', from: '"Luis Ortega" <lortega@acme-construction.example>', body: '<div>Both PTZs on BV-101 and the 180 on BV-102.</div><div data-o-mail-quote="1">On Nov 28 Riley wrote:</div><p data-o-mail-quote="1">Is it only the cameras on BV-102?</p>' },
        { date: '2026-11-29 12:00:00', from: RILEY, note: true, type: 'comment', body: '<p>Can reach all three over RTSP from here. Suspect their NVR.</p>', attachments: [901] },
    ],
})
// The monitoring bot: no customer, the trailer is in the incident key
helpTicket({ id: 20450, name: '[BOT] Trailer BV-115: Router and all 4 cameras offline', team: TEAM.bigview, key: 'trailer-BV-115', description: '<p>ICMP ping unavailable since 10:53:24 Nov 28 (2+ days).</p>', created: '2026-11-28 16:53:00', creator: [31, 'Aaron Hubbard'] })
helpTicket({ id: 20451, name: '[BOT] Trailer BV-107: Battery critical', team: TEAM.bigview, key: 'trailer-BV-107', priority: '3', description: '<p>Battery below 20% for 6 hours.</p>', created: '2026-11-29 09:10:00', creator: [31, 'Aaron Hubbard'] })
// Internal work, owned by someone with no OMNI login
helpTicket({
    id: 20460, name: 'Replace both PTZs on Trailer BV-118', team: TEAM.bigview, stageId: 44, user: [31, 'Aaron Hubbard'], priority: '2', creator: [31, 'Aaron Hubbard'],
    description: '<p>Both PTZs fogging. Parts ordered.</p>', created: '2026-11-20 13:00:00',
    thread: [{ date: '2026-11-25 18:30:00', from: '"Aaron Hubbard" <ahubbard@bigview.example>', note: true, type: 'comment', body: '<p>Parts arrived, scheduling the swap.</p>' }],
})
// Waiting on the customer
helpTicket({
    id: 20470, name: 'Gate camera angle at Denver Tech Center', owner: 'skyline', stageId: 41, user: [30, 'Riley Technical Manager'],
    description: '<p>Can the gate camera be turned toward the north entrance?</p>', created: '2026-11-24 17:00:00',
    thread: [{ date: '2026-11-24 19:00:00', from: RILEY, body: '<p>Yes. Which entrance exactly, the truck gate or the pedestrian one?</p>' }],
})
// Not ours to import: already closed, and another team's
helpTicket({ id: 20300, name: 'BV-104 loose mast bolt', team: TEAM.bigview, stageId: 57, description: '<p>Tightened.</p>', created: '2026-10-02 12:00:00' })
helpTicket({ id: 20301, name: 'Printer offline at Hope Church', team: TEAM.other, description: '<p>Not a BIGView ticket.</p>' })

export const ODOO_DATA = {
    'fleet.vehicle': vehicles,
    'res.partner': partners,
    'sale.order': orders,
    'sale.order.line': lines,
    'sale.subscription.plan': PLAN_RECORDS,
    'helpdesk.ticket': helpTickets,
    'helpdesk.stage': STAGES,
    'mail.message': mailMessages,
    'res.users': odooUsers,
}
// Which model a many2one field points at, for dotted paths such as order_id.subscription_state
const RELATED = { order_id: 'sale.order', partner_id: 'res.partner', driver_id: 'res.partner', stage_id: 'helpdesk.stage' }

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

    // Add a record, such as a new reply on a ticket (demo only)
    app.post('/sim/odoo/add', express.json(), (req, res) => {
        const { model, record } = req.body || {}
        if (!ODOO_DATA[model]) return res.status(404).json({ error: 'no such model' })
        const id = record.id ?? Math.max(0, ...ODOO_DATA[model].map(r => r.id)) + 1
        ODOO_DATA[model].push({ write_date: new Date().toISOString().slice(0, 19).replace('T', ' '), ...record, id })
        res.json({ ok: true, id })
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
