// ============================================================
// Fleet telemetry simulator: a local stand-in for the Victron VRM
// and Peplink InControl2 APIs, serving the demo fleet in fleet.js.
//
//   node scripts/demo/simulator.js            (listens on :4010)
//
// Point the app at it with:
//   VRM_API_BASE=http://localhost:4010/v2  VRM_API_TOKEN=demo  VRM_USER_ID=1
//   IC2_API_BASE=http://localhost:4010     IC2_CLIENT_ID=demo  IC2_CLIENT_SECRET=demo
//   ODOO_URL=http://localhost:4010         ODOO_API_KEY=demo   (fake Odoo, see odoo.js)
// ============================================================
import express from 'express'
import { TRAILERS, telemetry, cellular, trailerPosition, vrmName, ic2Name, staleDaysOf, routerDown } from './fleet.js'
import { registerFakeOdoo, ODOO_DATA } from './odoo.js'

const PORT = process.env.SIM_PORT || 4010
const app = express()
app.use(express.urlencoded({ extended: false }))

// Not every trailer exists in both systems
const VRM_UNITS = TRAILERS.filter(t => t.vrm !== false)
const IC2_UNITS = TRAILERS.filter(t => t.ic2 !== false)
const byVrmId = new Map(VRM_UNITS.map(t => [t.vrmId, t]))
const byIc2Id = new Map(IC2_UNITS.map(t => [t.ic2Id, t]))

// ---------- Victron VRM ----------

app.get('/v2/users/:userId/installations', (req, res) => {
    res.json({
        success: true,
        records: VRM_UNITS.map(t => ({ idSite: t.vrmId, name: vrmName(t), identifier: `sim-${t.vrmId}`, ...(req.query.extended ? extendedFields(t) : {}) })),
    })
})

app.get('/v2/installations/:id/diagnostics', (req, res) => {
    const t = byVrmId.get(parseInt(req.params.id))
    if (!t) return res.status(404).json({ success: false, errors: 'Unknown installation' })
    // A Cerbo that was installed but has never uploaded anything
    if (t.scenario === 'no_data') return res.json({ success: true, records: [] })
    const v = telemetry(t)
    const rec = (Device, code, rawValue) => ({ idSite: t.vrmId, timestamp: v.ts, Device, code, rawValue })
    const records = [
            rec('Battery Monitor', 'SOC', v.soc),
            rec('Battery Monitor', 'V', v.voltage),
            rec('Battery Monitor', 'I', v.current),
            rec('Battery Monitor', 'P', v.battPower),
            rec('Battery Monitor', 'BT', v.temp),
            rec('Battery Monitor', 'CE', v.consumedAh),
            rec('Solar Charger', 'ScW', v.solarW),
            // the charger's own measurement of the battery: above the monitor's by what the cable loses while charging
            rec('Solar Charger', 'ScV', Math.round((v.voltage + 0.02 * Math.max(v.current, 0)) * 100) / 100),
            rec('Solar Charger', 'YT', v.yieldToday),
            rec('Solar Charger', 'YY', v.yieldYesterday),
            rec('Solar Charger', 'MPPT', v.mppt),
            rec('Solar Charger', 'ScS', v.mppt),
            rec('Solar Charger', 'H19', v.lifetimeKwh),
            rec('System overview', 'Pc', v.load),
            rec('System overview', 'bv', v.voltage),
            rec('Gateway', 'FW', 'v3.40'),
        ]
    // BV-104 had its solar charger replaced: VRM still lists the old one, first, with the last values it sent
    if (t.unit === 'BV-104') {
        const dead = v.ts - 40 * 86400
        for (const r of records) if (r.Device === 'Solar Charger') r.instance = 280
        const at = records.findIndex(r => r.Device === 'Solar Charger')
        records.splice(at, 0, ...['ScW', 'YT', 'YY', 'ScS'].map(code => ({ ...rec('Solar Charger', code, 0), instance: 279, timestamp: dead })))
    }
    // BV-108's BMS dropped off the Cerbo five hours ago: its readings stopped, the charger still measures the battery
    if (t.unit === 'BV-108') {
        for (const r of records) if (r.Device === 'Battery Monitor') r.timestamp = v.ts - 5 * 3600
    }
    // BV-117 is the newer build: a 628 Ah bank whose BMS reports its two modules, with a shunt beside it.
    // The BMS says 20 points less than the voltage would suggest, and the shunt agrees with the BMS.
    if (t.unit === 'BV-117') {
        const real = Math.max(5, Math.round(v.soc - 20))
        for (const r of records) if (r.Device === 'Battery Monitor') { r.instance = 512; if (r.code === 'SOC') r.rawValue = real; if (r.code === 'I') r.rawValue = 0 }
        records.unshift(...[['V', v.voltage], ['I', v.current], ['SOC', real + 1], ['CE', -120], ['H1', -300], ['H6', -650], ['ca', 628]].map(([c, x]) => ({ ...rec('Battery Monitor', c, x), instance: 279 })))
        records.push(...[['SOH', 100], ['mon', 2], ['mof', 0], ['mcV', 3.33], ['McV', 3.34], ['ca', Math.round(6.28 * real)]].map(([c, x]) => ({ ...rec('Battery Monitor', c, x), instance: 512 })))
        records.push(rec('System overview', 'bs', real), rec('Solar Charger', 'ScERR', 0), rec('Solar Charger', 'YU', 321.5), rec('Solar Charger', 'MCPT', 1002))
        records.push({ ...rec('Gateway', 'mu', 52), timestamp: v.ts - 3 * 86400 })
    }
    // BV-113's battery monitor lost its link to the Cerbo: VRM goes on listing a full battery at rest,
    // while the charger, and the Cerbo's own figure, measure the battery as it is
    if (t.unit === 'BV-113') {
        for (const r of records) {
            if (r.Device === 'Battery Monitor') {
                r.timestamp = v.ts - 27 * 60
                if (r.code === 'V') r.rawValue = Math.round((v.voltage + 1.2) * 10) / 10
                if (r.code === 'SOC') r.rawValue = 99
                if (r.code === 'I' || r.code === 'P') r.rawValue = 0
            }
        }
        // with no battery monitor to go by, the Cerbo's own battery voltage is the charger's
        records.find(r => r.code === 'bv').rawValue = records.find(r => r.code === 'ScV').rawValue
        // no load figure of its own on this one: what it uses has to come from the battery monitor
        records.splice(records.findIndex(r => r.code === 'Pc'), 1)
    }
    res.json({ success: true, records })
})

// What the installation list adds when asked for its optional fields
function extendedFields(t) {
    const v = telemetry(t)
    const now = Math.floor(Date.now() / 1000)
    const alarms = []
    if (t.scenario === 'low_battery') alarms.push({ idAlarm: t.vrmId, description: 'Voltage', device: 'Battery Monitor', started: now - 86400, cleared: null })
    if (t.scenario === 'hot_battery') alarms.push({ idAlarm: t.vrmId + 1, description: 'State of charge', device: 'Battery Monitor', started: now - 5400, cleared: null })
    // one unit's clock was never set
    const utc = t.vrmId % 11 === 0
    return {
        last_timestamp: v.ts, timezone: utc ? 'UTC' : 'America/Chicago', timezone_offset: utc ? 0 : -21600, current_time: '12:00',
        alarm: alarms.length > 0, num_alarms: alarms.length, current_alarms: alarms,
        extended: [{ code: 'v', rawValue: 'v3.40' }, { code: 'bv', rawValue: String(v.voltage) }],
    }
}

app.get('/v2/installations/:id/alarms', (req, res) => {
    const t = byVrmId.get(parseInt(req.params.id))
    if (!t) return res.status(404).json({ success: false })
    const now = Math.floor(Date.now() / 1000)
    const records = []
    if (t.scenario === 'hot_battery') records.push({ type: 'alarm', name: 'High battery temperature', device: 'Battery Monitor', started: now - 5400 })
    if (t.scenario === 'low_battery') records.push({ type: 'warning', name: 'Low state of charge', device: 'Battery Monitor', started: now - 86400 })
    res.json({ success: true, records })
})

app.get('/v2/installations/:id/system-overview', (req, res) => {
    const t = byVrmId.get(parseInt(req.params.id))
    if (!t) return res.status(404).json({ success: false })
    res.json({
        success: true,
        records: {
            name: vrmName(t),
            devices: [
                { name: 'Cerbo GX', productCode: 'C030', machineSerialNumber: `HQ22${t.vrmId}`, firmwareVersion: 'v3.40' },
                { name: 'SmartSolar MPPT 150/45', productCode: 'A06C', machineSerialNumber: `HQ21${t.vrmId}`, firmwareVersion: 'v1.61' },
                { name: 'Lynx Smart BMS 500', productCode: 'A3E5', machineSerialNumber: `HQ23${t.vrmId}`, firmwareVersion: 'v1.10' },
            ],
        },
    })
})

app.get('/v2/installations/:id/stats', (req, res) => {
    const t = byVrmId.get(parseInt(req.params.id))
    // VRM keeps the Cerbo's battery percentage hour by hour: only the newer-build trailer has one worth having
    if (!t || t.unit !== 'BV-117') return res.json({ success: true, records: {} })
    const real = Math.max(5, Math.round(telemetry(t).soc - 20))
    const end = Number(req.query.end) * 1000 || Date.now(), start = Number(req.query.start) * 1000 || end - 86400000
    const bs = []
    for (let h = Math.ceil(start / 3600000); h * 3600000 <= end; h++) bs.push([h * 3600000, real + Math.round(4 * Math.sin(h / 4))])
    res.json({ success: true, records: { bs } })
})

// ---------- Peplink InControl2 ----------

app.post('/api/oauth2/token', (req, res) => {
    res.json({ access_token: 'sim-token', refresh_token: 'sim-refresh', expires_in: 86400 })
})

// A time the way InControl writes it: America/Chicago's wall clock, no zone
const ic2Stamp = (ms) => new Date(ms).toLocaleString('sv-SE', { timeZone: 'America/Chicago' }).replace(' ', 'T')

function device(t) {
    const c = cellular(t)
    const pos = trailerPosition(t)
    return {
        id: t.ic2Id,
        name: ic2Name(t),
        sn: `1934-SIM-${t.ic2Id}`,
        status: c.online ? 'online' : 'offline',
        product_name: 'Peplink MAX BR1 Pro 5G',
        fw_ver: '8.4.1',
        client_count: c.online ? 3 + Math.round(t.seed * 3) : 0,
        uptime: c.online ? 86400 * (3 + Math.round(t.seed * 20)) : 0,
        // As InControl does it: times on the group's own clock (U.S. Central) with no zone. last_online is
        // when the router last CAME online; offline_at is when it went offline.
        last_online: ic2Stamp(Date.now() - ((c.online ? 0 : staleDaysOf(t) || 2) + 3 + Math.round(t.seed * 9)) * 86400000),
        offline_at: c.online ? null : ic2Stamp(Date.now() - (staleDaysOf(t) || 2) * 86400000),
        group_timezone_label: 'America/Chicago',
        gps_support: true,
        gps_exist: !!pos,
        latitude: pos?.lat ?? null,
        longitude: pos?.lon ?? null,
        interfaces: [{
            id: 1,
            name: 'Cellular',
            type: 'gobi',
            virtualType: 'cellular',
            status: c.online ? 'Connected' : 'Disconnected',
            status_led: c.online ? 'green' : 'red',
            carrier_name: c.carrier,
            ip: c.online ? `10.${t.ic2Id % 250}.0.2` : null,
            gobi_data_tech: '5G NSA',
            gobi_band_class_name: 'n71',
            signal_bar: c.online ? c.signal_bar : 0,
            cellular_signals: c.online ? { rsrp: c.rsrp, rsrq: c.rsrq, rssi: c.rssi, sinr: c.sinr } : null,
            apn: 'vzwinternet',
            imei: `35${String(t.ic2Id).padStart(13, '0')}`,
            sims: [{ id: 1, simCardDetected: true, active: true, mtn: c.carrier, iccid: `8901${t.ic2Id}`, apn: 'vzwinternet' }],
        }],
    }
}

app.get('/rest/o/:org/g/:group/d', (req, res) => {
    res.json({ data: IC2_UNITS.map(device) })
})

app.get(['/rest/o/:org/g/:group/bandwidth_per_device', '/rest/o/:org/bandwidth_per_device'], (req, res) => {
    res.json({
        data: IC2_UNITS.filter(t => !routerDown(t)).map(t => {
            const mb = cellular(t).usageMbToday
            const total = mb * 1024 * 1024
            return { id: t.ic2Id, name: ic2Name(t), upload: Math.round(total * 0.7), download: Math.round(total * 0.3), total }
        }),
    })
})

// The client list: four cameras, a PoE switch and the Cerbo on each online router. Two units are made
// to show the faults: one lost a camera a few minutes after the simulator started, and one's Cerbo
// is not on the router at all.
const SIM_STARTED = Date.now()
app.get('/rest/o/:org/g/:group/client', (req, res) => {
    const stamp = new Date().toISOString().slice(0, 19)
    const data = []
    const online = IC2_UNITS.filter(t => !routerDown(t))
    online.forEach((t, n) => {
        const device = { id: t.ic2Id, name: ic2Name(t) }
        const mac = (kind, i) => `${kind}:${String(t.ic2Id % 256).padStart(2, '0')}:${String(i).padStart(2, '0')}`
        const add = (c) => data.push({ client_id: `${t.ic2Id}-${c.mac}`, device, status: 'active', active: true, last_seen: stamp, first_appear: stamp, ...c })
        // the second online unit loses its fourth camera two minutes in
        const cameras = n === 1 && Date.now() - SIM_STARTED > 2 * 60 * 1000 ? 3 : 4
        for (let i = 1; i <= cameras; i++) add({ mac: mac('1C:C3:16', i), manufacturer: 'Xiamen Milesight IoT Co., Ltd.', connection_type: 'ethernet', ip: `192.168.50.${34 + i}` })
        add({ mac: mac('84:E5:D8', 9), manufacturer: 'Guangdong UNIPOE IoT Technology Co.,Ltd.', connection_type: 'ethernet', ip: '192.168.50.2' })
        // a Cerbo that has stopped reporting is, on most units, simply not on the router
        const silent = !!staleDaysOf(t)
        if (!silent || n % 2 === 0) add({ mac: mac('68:4E:05', 7), manufacturer: 'HUNAN FN-LINK TECHNOLOGY LIMITED', name: 'einstein', connection_type: 'wireless', ssid: 'BigView IoT', signal: -70 - Math.round(t.seed * 14), ip: '192.168.50.171' })
    })
    res.json({ resp_code: 'SUCCESS', data })
})

app.get('/rest/o/:org/g/:group/d/:id/loc', (req, res) => {
    const t = byIc2Id.get(parseInt(req.params.id))
    const pos = t && trailerPosition(t)
    if (!pos) return res.status(404).json({ data: [] })
    // As InControl does it: the time the router took the position, in InControl's own clock (U.S. Central)
    // with no zone. An online router's is a few minutes old; an offline router's is from before it went quiet.
    const taken = cellular(t).online ? Date.now() - Math.round(1 + t.seed * 12) * 60000 : Date.now() - (staleDaysOf(t) || 2) * 86400000
    res.json({ data: [{ la: pos.lat, lo: pos.lon, ts: ic2Stamp(taken) }] })
})

// InControl's connection tests: the group's profiles, and each router's results. One speed test a
// day at 2 PM Central for as long as the router has been online; a weak-signal unit fails some.
app.get('/rest/o/:org/g/:group/connection_test', (req, res) => {
    res.json({ resp_code: 'SUCCESS', data: { profiles: [
        { profile_id: 1, name: 'Daily speed test', profile_type: 'conn_test', enabled: true, primary_connection: 'cellular_wan', connection_name: 'Cellular',
            test_types: [{ test_type: 'speedtest', upload_fail_rate: 10000, download_fail_rate: 50000 }], schedules: [{ schedule_type: 'daily', hour: 14, minute: 0 }], log_failed_test: true },
    ], supported_products: [], unsupported_products: [] } })
})
app.get('/rest/o/:org/g/:group/d/:id/conn_test_reports', (req, res) => {
    const t = byIc2Id.get(parseInt(req.params.id))
    if (!t) return res.status(404).json({ resp_code: 'INVALID_INPUT' })
    const c = cellular(t)
    const lastOnline = c.online ? Date.now() : Date.now() - (staleDaysOf(t) || 2) * 86400000
    const from = Date.parse(`${req.query.start || '1970-01-01T00:00:00'}Z`), to = Date.parse(`${req.query.end || '2100-01-01T00:00:00'}Z`)
    const weak = t.seed > 0.82                  // these units sit in poor coverage
    const base = weak ? 38 + t.seed * 30 : 140 + t.seed * 320
    const data = []
    for (let d = 44; d >= 0; d--) {
        const day = new Date(Date.now() - d * 86400000)
        const at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 20, 0, Math.round(t.seed * 50))    // 2 PM Central
        if (at > lastOnline || at > Date.now() || at < from || at > to) continue
        const wobble = 0.72 + (((t.ic2Id * 31 + d * 17) % 53) / 53) * 0.5
        const down = Math.round(base * wobble * 100) / 100, up = Math.round((base * wobble * 0.16 + 3) * 100) / 100
        data.push({ org_id: 'demo', group_id: 1, device_id: t.ic2Id, profile_id: 1, profile_name: 'Daily speed test', sn: `1934-SIM-${t.ic2Id}`, unixtime: Math.floor(at / 1000),
            report_id: `${t.ic2Id}-${Math.floor(at / 86400000)}`, data: [{ type: 'speedtest', up, down, duration: 36 + (d % 5), sent: 0, received: 0, unit: 'Mbps', success: down >= 50 && up >= 10 }] })
    }
    res.json({ resp_code: 'SUCCESS', data })
})

// ---------- Odoo (read-only fake) ----------
registerFakeOdoo(app, express)

app.listen(PORT, () => {
    console.log(`Fleet simulator: ${VRM_UNITS.length} VRM installations, ${IC2_UNITS.length} routers on http://localhost:${PORT}`)
    console.log(`Fake Odoo: ${ODOO_DATA['fleet.vehicle'].length} vehicles, ${ODOO_DATA['sale.order'].length} subscriptions`)
})
