// ============================================================
// Fleet board: one complete row per physical trailer — health,
// diagnosis, telemetry, network, location, customer, rental.
//
// Identity and "is it in service?" come from the roster; health is
// decided here and nowhere else. The trailer list, site list, home
// pages, map, morning digest and action queue all read these rows,
// so they can never disagree about the state of a trailer.
// ============================================================
import { dailyEnergy, routerClients, fleetRules, vrmMeta } from '../state.js';
import { clockProblem } from './vrmMeta.js';
import { summarizeRouter, cerboLinkNote, CAMERA_GRACE_MS } from './routerClients.js';
import { getCompanies, getRentals } from '../db.js';
import { batteryFor } from '../config.js';
import { hasVrmData, todayStr, formatAge } from '../lib/util.js';
import { computeAlerts } from './alerts.js';
import { computeTechStatus, computeHealthGrade, silentTelemetryStatus } from './intelligence.js';
import { refreshRoster, getRoster } from './roster.js';
import { siteSubscriptions } from './siteSubs.js';
import { routerOfflineAt } from './ic2Time.js';

// Sort order: things to act on first, the yard last
const SEVERITY = { offline: 0, attention: 1, watch: 2, unknown: 3, good: 4, inactive: 5 };

// When the trailer last sent anything. VRM time if there is a Cerbo (stale or
// not, so a silent Cerbo shows how long it has been silent); otherwise the
// router's last check-in: for an offline router, when InControl says it went offline (ic2Time.js),
// never the time it was polled.
// Once the router is down too, it is whichever of the two was heard from last: a Cerbo that dropped off
// days before its router did would otherwise make a trailer that went dark an hour ago look days gone.
export function lastSeenFor(snap, pw) {
    const routerSeen = routerOfflineAt(pw);
    if (snap?.vrm_timestamp) return routerSeen != null ? Math.max(snap.vrm_timestamp, routerSeen) : snap.vrm_timestamp;
    if (pw?.online) return pw.timestamp || null;
    return routerSeen ?? snap?.timestamp ?? null;
}

// A unit is not ready to ship below this battery percentage
export const YARD_MIN_SOC = 50;

// A unit in the yard is never an outage. What matters there is whether it
// could ship today.
function yardState(u, live, lastSeen) {
    const status = u.trailer?.status;
    if (u.placement === 'shop') return { ready: false, note: 'Out of service' };
    if (status === 'maintenance') return { ready: false, note: 'In maintenance' };
    if (live) {
        // No energy-deficit judgement here: panels in the yard may be covered, indoors or on shore power
        const ts = computeTechStatus(u.site_id, {}) || {};
        if (ts.status === 'attention') return { ready: false, note: ts.reason };
        const soc = Number(u.snap?.battery_soc);
        if (u.snap?.battery_soc != null && Number.isFinite(soc) && soc < YARD_MIN_SOC) {
            return { ready: false, note: `Battery at ${Math.round(soc)}%: charge it before it ships` };
        }
        return { ready: true, note: 'Reporting normally' };
    }
    if (u.router?.online) {
        return u.snap ? { ready: false, note: 'Router online, Cerbo not reporting' } : { ready: true, note: 'Router online' };
    }
    if (!u.snap && !u.router) return { ready: false, note: 'No Cerbo or router linked' };
    return { ready: false, note: lastSeen ? `Powered down — last data ${formatAge(Date.now() - lastSeen)} ago` : 'Powered down' };
}

function assess(u, alertsMap, live, lastSeen, warming) {
    // Just restarted: a trailer with no data yet simply hasn't been polled
    if (warming && !live) return { health: 'unknown', diagnosis: 'Waiting for data after a restart', yard: u.in_service ? null : { ready: false, note: 'Waiting for data' } };
    if (!u.in_service) {
        const yard = yardState(u, live, lastSeen);
        return { health: 'inactive', diagnosis: yard.ready && yard.note === 'Reporting normally' ? 'Ready to deploy' : yard.note, yard };
    }
    if (!u.snap && !u.router) return { health: 'unknown', diagnosis: "No Cerbo or router linked — can't be monitored", yard: null };
    if (!live) {
        const s = silentTelemetryStatus(u.snap, u.router);
        return { health: s.status, diagnosis: s.reason, yard: null, cerbo_silent: !!s.cerbo_silent };
    }
    const ts = computeTechStatus(u.site_id, alertsMap) || {};
    return { health: ts.status || 'good', diagnosis: ts.reason || null, yard: null };
}

export async function buildTrailerBoard() {
    const [roster, companies] = await Promise.all([refreshRoster(), getCompanies()]);
    const companyById = new Map(companies.map(c => [c.id, c]));
    const today = todayStr();

    const alertsMap = {};
    for (const alert of computeAlerts()) alertsMap[alert.site_id] = alert.streak_days;

    const out = [];
    for (const u of roster.units) {
        if (u.hidden) continue;   // retired units aren't part of the fleet
        const { snap, router: pw, rental, site } = u;
        const live = hasVrmData(snap);
        const lastSeen = lastSeenFor(snap, pw);
        const assessed = assess(u, alertsMap, live, lastSeen, roster.warming);
        const { cerbo_silent } = assessed;
        let { health, diagnosis, yard } = assessed;
        // What the router sees plugged into it. Judged only while the router is online and has just reported.
        const seen = pw?.online && pw.id != null ? summarizeRouter(routerClients.get(pw.id), { unit: u.unit }) : null;
        const link = seen?.listed ? seen : null;
        if (cerbo_silent && link) {
            const note = cerboLinkNote(link.cerbo, true);
            if (note) diagnosis = `${diagnosis}. ${note[0].toUpperCase()}${note.slice(1)}`;
        }
        const cams = link?.cameras || null;
        // In the yard: a unit whose router sees fewer cameras than it should carry is not ready to ship
        if (yard?.ready && cams && cams.missing > 0 && cams.missing_for_ms >= CAMERA_GRACE_MS) {
            yard = { ready: false, note: `${cams.missing} of ${cams.expected} cameras not connected` };
            diagnosis = yard.note;
        }
        const meta = u.site_id != null ? vrmMeta.get(u.site_id) || null : null;
        const cameraFault = !!cams && u.in_service && health !== 'offline' && cams.missing > 0 && cams.missing_for_ms >= CAMERA_GRACE_MS && fleetRules.camera_missing === 'flag';
        if (cameraFault) {
            const text = `${cams.missing} of ${cams.expected} cameras not connected`;
            const had = health === 'good' && !cerbo_silent ? null : diagnosis;
            diagnosis = health === 'attention' ? [had, text].filter(Boolean).join('; ') : [text, had].filter(Boolean).join('; ');
            health = 'attention';
        }
        const customerId = rental?.company_id || site?.company_id || null;
        const customer = customerId ? companyById.get(customerId) : null;
        const energyToday = u.site_id != null ? (dailyEnergy.get(u.site_id) || {})[today] : null;
        const grade = live ? computeHealthGrade(u.site_id) : null;

        out.push({
            key: u.key,
            site_id: u.site_id,
            // Every telemetry id this trailer has been known by, so old links still find it
            site_ids: u.site_ids,
            trailer_id: u.trailer?.id ?? null,
            unit: u.unit,
            product_code: u.trailer?.product_code || null,
            asset_status: u.trailer?.status || null,
            vin: u.trailer?.vin || null,
            odoo_vehicle_id: u.trailer?.odoo_vehicle_id ?? null,
            health,
            diagnosis,
            // Not flagged, but its Cerbo is not reporting: the router says it is up, power can't be seen
            cerbo_silent: !!cerbo_silent,
            // From the router's client list: how many cameras are connected of how many there should be, and the Cerbo's link
            cameras: cams ? { connected: cams.connected, expected: cams.expected, missing: Math.max(0, cams.missing) } : null,
            camera_fault: cameraFault,
            // From VRM's own list: alarms VRM has raised for this Cerbo, its firmware and the clock it is on
            vrm_alarms: meta?.alarms?.length ? meta.alarms : [],
            cerbo: meta ? { firmware: meta.firmware, timezone: meta.timezone, utc_offset_hours: meta.utc_offset_hours, clock: clockProblem(meta, u.longitude ?? null) } : null,
            cerbo_link: link ? (link.cerbo || { connected: false, last_seen: null }) : null,
            in_service: u.in_service,
            not_deployed: !u.in_service,
            placement: u.placement,
            yard,
            grade: grade?.grade || null,
            deficit_streak: u.in_service ? (alertsMap[u.site_id] || 0) : 0,
            soc: live ? snap.battery_soc : null,
            // Where the percentage comes from: 'measured' on the newer build (the BMS's own, which VRM shows),
            // 'bms' on the standard build (the BMS's own, held to the pack voltage at the ends of the curve),
            // 'voltage' where there is no BMS figure (OMNI's own, from the pack voltage).
            // Beside it: the last figure when the trailer has gone quiet and the pack voltage.
            soc_from: snap?.soc_from ?? null,
            battery: snap?.battery ? {
                build: snap.battery.build, capacity_ah: batteryFor(u.unit).total_ah,
                soh: snap.battery.bms?.soh ?? null, modules_online: snap.battery.bms?.modules_online ?? null, modules_offline: snap.battery.bms?.modules_offline ?? null,
                cell_min_v: snap.battery.bms?.min_cell_v ?? null, cell_max_v: snap.battery.bms?.max_cell_v ?? null,
                shunt_soc: snap.battery.shunt?.soc ?? null, shunt_out_of_step: snap.battery.shunt_out_of_step,
            } : null,
            max_power_today_w: live ? snap.max_power_today_w ?? null : null,
            cerbo_started_at: snap?.cerbo_started_at ?? null,
            last_soc: snap?.battery_soc ?? null,
            voltage: snap?.battery_voltage ?? null,
            bms_soc: snap?.battery_soc_reported ?? null,
            battery_temp: live ? snap.battery_temp : null,
            solar_w: live ? snap.solar_watts : null,
            load_w: live ? snap.dc_load_watts : null,
            // Solar since midnight on the fleet's clock, as OMNI counts it. The trailer's own counter resets by
            // the Cerbo's clock, which on some trailers is hours out; it is only the fallback.
            yield_today_kwh: live ? (energyToday?.yield_wh != null ? Math.round(energyToday.yield_wh / 10) / 100 : snap.solar_yield_today) : null,
            expected_yield_kwh: energyToday?.expected_yield_wh != null ? energyToday.expected_yield_wh / 1000 : null,
            has_cerbo: !!snap,
            has_router: !!pw,
            router_name: pw?.name || null,
            online: !!pw?.online,
            signal_bars: pw?.cellular?.signal_bar ?? null,
            rsrp: pw?.cellular?.signal?.rsrp ?? null,
            carrier: pw?.cellular?.carrier || null,
            last_seen: lastSeen,
            latitude: u.latitude,
            longitude: u.longitude,
            position: u.position || null,
            site: site ? { id: site.id, name: site.name, is_hq: !!site.is_headquarters, source: u.site_source } : null,
            customer: customer ? { id: customer.id, name: customer.name } : null,
            rental: rental ? {
                id: rental.id, status: rental.status, job_site_id: rental.job_site_id, job_site_name: rental.job_site_name,
                company_name: rental.company_name, po_number: rental.po_number, commitment_term: rental.commitment_term,
                reserved_at: rental.reserved_at, delivered_at: rental.delivered_at, billing_start: rental.billing_start,
                calloff_at: rental.calloff_at, picked_up_at: rental.picked_up_at,
            } : null,
        });
    }

    out.sort((a, b) => (SEVERITY[a.health] - SEVERITY[b.health]) || a.unit.localeCompare(b.unit, undefined, { numeric: true }));
    return out;
}

// total = trailers in service; the yard is counted separately.
export function summarize(rows) {
    const s = { total: 0, offline: 0, attention: 0, watch: 0, good: 0, unknown: 0, inactive: 0, yard_ready: 0, yard_not_ready: 0 };
    for (const r of rows) {
        s[r.health] = (s[r.health] || 0) + 1;
        if (r.health !== 'inactive') s.total++;
        else if (r.yard?.ready) s.yard_ready++;
        else s.yard_not_ready++;
    }
    return s;
}

// Per-site rollup for the sites list
export async function buildSiteBoard(rows) {
    const trailerRows = rows || await buildTrailerBoard();
    const roster = getRoster();
    const [companies, openRentals] = await Promise.all([getCompanies(), getRentals({ open: true })]);
    const companyById = new Map(companies.map(c => [c.id, c]));
    const subs = await siteSubscriptions().catch(() => ({ bySite: new Map(), enabled: false }));
    return (roster.jobSites || []).map(js => {
        const trailers = trailerRows.filter(r => r.site?.id === js.id);
        const rentals = openRentals.filter(r => r.job_site_id === js.id);
        // An old site that was put away is only shown while something is still on it
        if (js.status === 'archived' && !trailers.length) return null;
        const s = summarize(trailers);
        const paid = subs.bySite.get(js.id) || null;
        return {
            id: js.id,
            uid: js.uid,
            name: js.name,
            // What the customer calls it (Odoo's Customer Reference), when that says more than the name does
            job: js.odoo_job_name && js.odoo_job_name.toLowerCase() !== String(js.name || '').toLowerCase() ? js.odoo_job_name : null,
            address: js.address,
            latitude: js.latitude,
            longitude: js.longitude,
            is_hq: !!js.is_headquarters,
            archived: js.status === 'archived',
            // Who is paying for it: its Odoo subscriptions. 'active' | 'ended' | 'none'. Null for the yard, when Odoo
            // is not connected, and until sites have been set up from subscriptions (no site has one yet).
            subscription: subs.enabled && subs.bySite.size > 0 && !js.is_headquarters ? { state: paid?.state || 'none', slots: paid?.slots ?? 0, orders: paid?.subscriptions || [] } : null,
            customer: js.company_id && companyById.get(js.company_id) ? { id: js.company_id, name: companyById.get(js.company_id).name } : null,
            trailers: trailers.length,
            health: s,
            worst: s.offline ? 'offline' : s.attention ? 'attention' : s.watch ? 'watch' : s.unknown ? 'unknown' : s.total ? 'good' : s.inactive ? 'inactive' : 'empty',
            rentals_open: rentals.length,
            rentals_billing: rentals.filter(r => r.status === 'billing' || r.status === 'called_off').length,
        };
    }).filter(Boolean).sort((a, b) => (a.is_hq - b.is_hq) || a.name.localeCompare(b.name));
}
