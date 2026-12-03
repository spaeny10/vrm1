// ============================================================
// Speed tests.
//
// InControl runs "connection tests" on the routers on a schedule
// the team sets there (for this fleet: a speed test on the cellular
// connection once a day). OMNI does not run any test and does not
// change the schedule. It reads each router's results and keeps
// them, so the history outlasts what InControl holds.
//
// Where InControl keeps them (checked against production,
// 2026-12-03; these addresses are not in Peplink's published list):
//   /connection_test                     the group's test profiles
//   /d/{id}/conn_test_reports?start&end  one router's results
//     { report_id, device_id, sn, profile_id, profile_name, unixtime (s, UTC),
//       data: [{ type: 'speedtest', down, up, unit: 'Mbps', duration (s), success }] }
// ============================================================
import { IC2_ORG_ID, IC2_GROUP_ID, IC2_CLIENT_ID, IC2_CLIENT_SECRET } from '../config.js';
import { dbAvailable, pepwaveCache } from '../state.js';
import { ic2Fetch } from './ic2Client.js';
import { saveSpeedTests, lastSpeedTestTimes } from '../db.js';

const DAY = 24 * 3600 * 1000;
const TO_MBPS = { mbps: 1, kbps: 1 / 1000, gbps: 1000, bps: 1 / 1e6 };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// InControl's results for one router, as rows OMNI keeps. A speed in a unit OMNI does not know is
// kept as unknown, not as a guess; anything that is not a speed test is left out.
export function readSpeedTests(reports) {
    const out = [];
    for (const r of Array.isArray(reports) ? reports : []) {
        const at = Number(r?.unixtime);
        if (!r || r.report_id == null || !Number.isFinite(at) || at <= 0) continue;
        (Array.isArray(r.data) ? r.data : []).forEach((t, i) => {
            if (t?.type !== 'speedtest') return;
            const k = TO_MBPS[String(t.unit || '').trim().toLowerCase()];
            const mbps = (v) => (k != null && num(v) != null ? Math.round(v * k * 100) / 100 : null);
            out.push({
                // (a report can hold more than one test: the first keeps the report's own id)
                report_id: i ? `${r.report_id}:${i}` : String(r.report_id),
                router_id: num(r.device_id), sn: r.sn || null,
                taken_at: at < 1e12 ? at * 1000 : at,
                profile_id: num(r.profile_id), profile_name: r.profile_name || null,
                down_mbps: mbps(t.down), up_mbps: mbps(t.up),
                duration_s: num(t.duration),
                success: typeof t.success === 'boolean' ? t.success : null,
            });
        });
    }
    return out;
}

// What each speed-test profile is held to, from the group's profiles: InControl fails a test under
// these. Map of profile_id -> { name, down_mbps, up_mbps, set_down_kbps, set_up_kbps, schedule }.
//
// The profile's rates are in kbps and InControl divides by 1024 to compare with a result in Mbps:
// across 7,531 real results (production, 2026-12-03) with the setting at 50,000 / 10,000, the
// lowest pass was 48.87 down and 9.79 up and the highest fail 48.82 and 9.75. 50,000 / 1024 = 48.83.
export function readSpeedBars(profiles) {
    const bars = new Map();
    for (const p of Array.isArray(profiles) ? profiles : []) {
        const t = (p?.test_types || []).find(x => x?.test_type === 'speedtest');
        if (!t || p.profile_id == null) continue;
        const s = (p.schedules || [])[0] || null;
        bars.set(Number(p.profile_id), {
            name: p.name || null, enabled: p.enabled !== false,
            down_mbps: num(t.download_fail_rate) != null ? Math.round(t.download_fail_rate / 1024 * 100) / 100 : null,
            up_mbps: num(t.upload_fail_rate) != null ? Math.round(t.upload_fail_rate / 1024 * 100) / 100 : null,
            set_down_kbps: num(t.download_fail_rate), set_up_kbps: num(t.upload_fail_rate),
            schedule: s ? { type: s.schedule_type || null, hour: num(s.hour), minute: num(s.minute) } : null,
        });
    }
    return bars;
}

// A router is asked again once its last kept test is this old: a daily test cannot have a new one sooner
const ASK_AFTER = 20 * 3600 * 1000;
// How far back to ask the first time
const FIRST_DAYS = 120;

// Which routers to ask now, and from when.
//   routers: [{ id, online }], last: Map(router id -> time of its last kept test), asked: Set of ids
//   already asked while offline (an offline router has no new tests: it is asked once, for its history)
export function speedTestsToAsk(routers, last, asked, now = Date.now()) {
    const out = [];
    for (const r of routers) {
        if (r?.id == null) continue;
        const since = last.get(r.id) ?? null;
        if (!r.online) {
            if (since != null || asked.has(r.id)) continue;
        } else if (since != null && now - since < ASK_AFTER) continue;
        out.push({ id: r.id, name: r.name, online: !!r.online, from: since != null ? since - 2 * DAY : now - FIRST_DAYS * DAY });
    }
    return out;
}

let bars = new Map();
let running = false;
const askedOffline = new Set();
export const speedTestStatus = { at: null, running: false, routers: 0, asked: 0, saved: 0, failed: 0, error: null };
export const speedBar = (profileId) => (profileId != null ? bars.get(Number(profileId)) || null : null);

const stamp = (ms) => new Date(ms).toISOString().slice(0, 19);
const pause = (ms) => new Promise(r => setTimeout(r, ms));

// Read new results from InControl and keep them. One router at a time, slowly: InControl limits how
// fast it may be asked, and the five-minute router poll shares that allowance.
export async function pollSpeedTests({ fetch = ic2Fetch, gap = 350 } = {}) {
    if (running || !dbAvailable || !IC2_CLIENT_ID || !IC2_CLIENT_SECRET) return null;
    const routers = [...pepwaveCache.values()];
    if (!routers.length) return null;           // the routers have not been read yet
    running = true; speedTestStatus.running = true;
    const base = `/rest/o/${IC2_ORG_ID}/g/${IC2_GROUP_ID}`;
    let asked = 0, saved = 0, failed = 0, error = null;
    try {
        try {
            const p = await fetch(`${base}/connection_test`);
            bars = readSpeedBars(p?.data?.profiles);
        } catch (err) { error = `profiles: ${err.message}`; }
        const todo = speedTestsToAsk(routers, await lastSpeedTestTimes(), askedOffline);
        for (const r of todo) {
            try {
                const res = await fetch(`${base}/d/${r.id}/conn_test_reports?start=${stamp(r.from)}&end=${stamp(Date.now() + DAY)}`);
                asked++;
                const rows = readSpeedTests(res?.data).map(x => ({ ...x, router_id: r.id, router_name: r.name }));
                if (rows.length) saved += await saveSpeedTests(rows);
                if (!r.online) askedOffline.add(r.id);
            } catch (err) {
                failed++; error = String(err.message).slice(0, 200);
                // told to slow down: stop, and pick up where this left off next time
                if (/429|rate_limit/i.test(error)) break;
            }
            await pause(gap);
        }
        if (asked || failed) console.log(`  Speed tests: asked ${asked} routers, kept ${saved} results${failed ? `, ${failed} failed` : ''}`);
    } catch (err) {
        error = String(err.message).slice(0, 200);
        console.error('  Speed test read failed:', err.message);
    } finally {
        running = false;
        Object.assign(speedTestStatus, { at: Date.now(), running: false, routers: routers.length, asked, saved, failed, error });
    }
    return speedTestStatus;
}
