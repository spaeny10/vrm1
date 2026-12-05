// Run: npm test
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const HOUR = 3600 * 1000;
const now = Date.now();

// Registry as it looks in production: Trailer 619 was registered from its
// router (synthetic id -156) before its Cerbo (VRM 1004498) existed.
const registry = [
    { id: 179, unit_number: 'Trailer 619', vrm_site_id: -156, status: 'available' },
    { id: 200, unit_number: 'Trailer 572', vrm_site_id: 810619, status: 'on_rent' },
    // Yard and shop
    { id: 301, unit_number: 'Trailer 700', vrm_site_id: 700700, status: 'available' },     // dark at HQ
    { id: 302, unit_number: 'Trailer 560-BAD', vrm_site_id: null, status: 'on_rent' },    // name says shop
    { id: 307, unit_number: 'Trailer 740', vrm_site_id: 740740, status: 'available' },     // live at HQ
    { id: 304, unit_number: 'Trailer 720', vrm_site_id: 720720, status: 'retired' },
    // Marked available, but sitting at a customer site
    { id: 303, unit_number: 'Trailer 710', vrm_site_id: 710710, status: 'available' },
    // Registry id is stale (no such VRM install); the live one is named "Trailer 730"
    { id: 305, unit_number: '730', vrm_site_id: 999999, status: 'on_rent' },
    // On rent with nothing linked
    { id: 306, unit_number: 'Trailer 750', vrm_site_id: null, status: 'on_rent' },
    // Live at HQ but at 31%
    { id: 308, unit_number: 'Trailer 760', vrm_site_id: 760760, status: 'available' },
    // On rent: the Cerbo dropped off three days ago, the router an hour ago
    { id: 309, unit_number: 'Trailer 770', vrm_site_id: 770770, status: 'on_rent' },
];
const AUSTIN = 7, HQ = 9;
const assignments = [
    { site_id: -156, job_site_id: AUSTIN, latitude: 30.2, longitude: -97.7 },
    { site_id: 810619, job_site_id: AUSTIN }, { site_id: 798561, job_site_id: AUSTIN },
    { site_id: 983021, job_site_id: AUSTIN }, { site_id: 755841, job_site_id: AUSTIN },
    { site_id: -8, job_site_id: AUSTIN }, { site_id: -1, job_site_id: AUSTIN },
    { site_id: 710710, job_site_id: AUSTIN }, { site_id: 730730, job_site_id: AUSTIN }, { site_id: 770770, job_site_id: AUSTIN },
    { site_id: 760760, job_site_id: HQ },
    { site_id: 700700, job_site_id: HQ }, { site_id: 740740, job_site_id: HQ }, { site_id: 720720, job_site_id: HQ },
];
mock.module('../db.js', {
    namedExports: {
        getTrailers: async () => registry,
        getTrailerAssignments: async () => assignments,
        getJobSites: async () => [
            { id: AUSTIN, name: 'Austin, Texas #2', company_id: null },
            { id: HQ, name: 'Big View HQ', company_id: null, is_headquarters: true },
        ],
        getCompanies: async () => [],
        getRentals: async () => [{ id: 1, trailer_id: 306, job_site_id: AUSTIN, status: 'billing' }],
        getRentalCountsByTrailer: async () => new Map([[306, 1]]),
        getSetting: async () => null, getDailyEnergy: async () => [], getMaintenanceStatsBySite: async () => [],
        getOdooRecords: async () => [], getSiteSubscriptions: async () => [],
    },
});
mock.module('./alerts.js', { namedExports: { computeAlerts: () => [] } });

const { snapshotCache, pepwaveCache, markVrmPollComplete, fleetRules } = await import('../state.js');
fleetRules.cerbo_silent = 'flag';      // these tests describe a silent Cerbo as a fault; the default is tested at the end
const { buildTrailerBoard, summarize } = await import('./board.js');
const { getRoster } = await import('./roster.js');
const { silentTelemetryStatus, computeTechStatus } = await import('./intelligence.js');

const snap = (id, name, ageMs, soc = 80) => ({
    site_id: id, site_name: name, timestamp: now, vrm_timestamp: now - ageMs,
    battery_soc: soc, battery_voltage: 26.4, solar_watts: 100,
});
const router = (id, name, online, extra = {}) => ({ id, name, online, timestamp: now, ...extra });

snapshotCache.set(1004498, snap(1004498, 'Trailer 619', 23 * 24 * HOUR, 4));
snapshotCache.set(810619, snap(810619, 'Trailer 572', 5 * 60 * 1000));
snapshotCache.set(798561, snap(798561, 'Trailer 574', 21 * HOUR));
snapshotCache.set(983021, snap(983021, 'Trailer 617', 70 * 60 * 1000, 6));
snapshotCache.set(755841, snap(755841, 'Trailer 548', 11 * 24 * HOUR, 46));
snapshotCache.set(700700, snap(700700, 'Trailer 700', 5 * 24 * HOUR));
snapshotCache.set(740740, snap(740740, 'Trailer 740', 5 * 60 * 1000, 91));
snapshotCache.set(710710, snap(710710, 'Trailer 710', 5 * 24 * HOUR));
snapshotCache.set(720720, snap(720720, 'Trailer 720', 5 * 24 * HOUR));
snapshotCache.set(730730, snap(730730, 'Trailer 730', 5 * 60 * 1000));
snapshotCache.set(760760, snap(760760, 'Trailer 760', 5 * 60 * 1000, 31));
snapshotCache.set(770770, snap(770770, 'Trailer 770', 3 * 24 * HOUR, 60));
const utc = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
pepwaveCache.set('Trailer 760', router(76, 'Trailer 760', true));
pepwaveCache.set('Trailer 770', router(77, 'Trailer 770', false, { last_online: utc(now - 9 * HOUR), offline_at: utc(now - HOUR), timezone: 'UTC' }));
pepwaveCache.set('Trailer 619', router(156, 'Trailer 619', true));
pepwaveCache.set('Trailer 572', router(96, 'Trailer 572', true));
pepwaveCache.set('trailer 574 ', router(89, 'trailer 574 ', true)); // sloppy name in IC2
pepwaveCache.set('Trailer 617', router(120, 'Trailer 617', true));
pepwaveCache.set('Trailer 548', router(60, 'Trailer 548', false, { last_online: '2026-10-28 09:00:00', offline_at: '2026-10-30 06:40:00', timezone: 'UTC' }));
pepwaveCache.set('Trailer 502', router(8, 'Trailer 502', true));
pepwaveCache.set('Trailer 700', router(70, 'Trailer 700', false));
pepwaveCache.set('Trailer 740', router(74, 'Trailer 740', true));
pepwaveCache.set('Trailer 710', router(71, 'Trailer 710', false));
pepwaveCache.set('Trailer 560-BAD', router(56, 'Trailer 560-BAD', false));

// Before the first poll finishes, a trailer with no data yet is "waiting", never "unmonitored"
const warmingRows = await buildTrailerBoard();
const warmingIssues = getRoster().issues.length;
markVrmPollComplete();

const rows = await buildTrailerBoard();
const byUnit = u => rows.filter(r => r.unit.trim().toLowerCase() === u.toLowerCase());

test('right after a restart nothing is called unmonitored and no record issues are raised', () => {
    const r = warmingRows.find(x => x.unit === 'Trailer 750');
    assert.equal(r.health, 'unknown');
    assert.equal(r.diagnosis, 'Waiting for data after a restart');
    assert.equal(warmingIssues, 0);
    assert.ok(getRoster().issues.some(i => i.type === 'no_telemetry'), 'reported once the first poll is in');
});

test('router and Cerbo of one trailer are one row, keeping its job site', () => {
    const r = byUnit('Trailer 619');
    assert.equal(r.length, 1);
    assert.equal(r[0].site_id, 1004498);
    assert.equal(r[0].trailer_id, 179);
    assert.equal(r[0].site?.name, 'Austin, Texas #2');
});

test('silent Cerbo behind an online router needs attention, not healthy', () => {
    const r = byUnit('Trailer 619')[0];
    assert.equal(r.health, 'attention');
    assert.match(r.diagnosis, /Cerbo silent 23d — router online/);
    assert.match(r.diagnosis, /last SOC 4%/);
});

test('loose name match finds the router, and does not add a duplicate row', () => {
    const r = byUnit('Trailer 574');
    assert.equal(r.length, 1);
    assert.equal(r[0].online, true);
    assert.equal(r[0].health, 'attention');
});

test('briefly late Cerbo is watch, unless the last SOC was critical', () => {
    assert.equal(silentTelemetryStatus(snap(1, 'x', 70 * 60 * 1000), { online: true }).status, 'watch');
    assert.equal(byUnit('Trailer 617')[0].health, 'attention');
});

test('live trailers and router-only trailers are unaffected', () => {
    assert.equal(byUnit('Trailer 572')[0].health, 'good');
    const r502 = byUnit('Trailer 502')[0];
    assert.equal(r502.health, 'good');
    assert.equal(r502.diagnosis, 'Network only — no Cerbo in VRM');
    assert.equal(r502.has_cerbo, false);
});

test('router and Cerbo both down is offline, and last_seen is the Cerbo time, not poll time', () => {
    const r = byUnit('Trailer 548')[0];
    assert.equal(r.health, 'offline');
    assert.ok(now - r.last_seen > 10 * 24 * HOUR);
});

test('offline router-only device reports its last check-in, not the poll time', async () => {
    pepwaveCache.set('Trailer 501', router(1, 'Trailer 501', false, { last_online: '2026-01-05 08:00:00', offline_at: '2026-01-10 12:00:00', timezone: 'UTC' }));
    const r = (await buildTrailerBoard()).find(x => x.unit === 'Trailer 501');
    assert.equal(r.health, 'offline');
    assert.ok(now - r.last_seen > 24 * HOUR);
});

test('a unit at HQ that goes dark is in the yard, not an outage', () => {
    const r = byUnit('Trailer 700')[0];
    assert.equal(r.health, 'inactive');
    assert.equal(r.in_service, false);
    assert.equal(r.yard.ready, false);
    assert.match(r.diagnosis, /Powered down — last data 5d ago/);
});

test('a live, healthy unit at HQ is ready to deploy', () => {
    const r = byUnit('Trailer 740')[0];
    assert.equal(r.health, 'inactive');
    assert.equal(r.yard.ready, true);
    assert.equal(r.diagnosis, 'Ready to deploy');
});

test('a BAD/RMA-named unit is out of service whatever its status says', () => {
    const r = byUnit('Trailer 560-BAD')[0];
    assert.equal(r.health, 'inactive');
    assert.equal(r.diagnosis, 'Out of service');
    assert.equal(r.yard.ready, false);
});

test('an "available" unit sitting at a customer site still shows offline', () => {
    const r = byUnit('Trailer 710')[0];
    assert.equal(r.health, 'offline');
    assert.equal(r.in_service, true);
});

test('retired units are left off the board', () => {
    assert.equal(byUnit('Trailer 720').length, 0);
});

test('a stale registry id adopts the live VRM install with the same unit number', () => {
    const r = rows.filter(x => x.trailer_id === 305 || x.site_id === 730730);
    assert.equal(r.length, 1);
    assert.equal(r[0].site_id, 730730);
    assert.equal(r[0].trailer_id, 305);
    assert.equal(r[0].health, 'good');
});

test('a rented trailer with nothing linked is visible, located by its rental', () => {
    const r = byUnit('Trailer 750')[0];
    assert.equal(r.health, 'unknown');
    assert.equal(r.site?.name, 'Austin, Texas #2');
    assert.equal(r.site?.source, 'rental');
    assert.ok(rows.indexOf(r) < rows.indexOf(byUnit('Trailer 572')[0]), 'sorted ahead of healthy trailers');
});

test('fleet totals count trailers in service; the yard is counted apart', () => {
    const s = summarize(rows);
    assert.equal(s.inactive, 4);                              // 700, 740, 760 at HQ and 560-BAD
    assert.equal(s.yard_ready, 1);
    assert.equal(s.yard_not_ready, 3);
    assert.equal(s.total, rows.length - 4);
});

test('a long deficit streak on a full battery is watch, not attention', () => {
    snapshotCache.set(840840, snap(840840, 'Trailer 840', 5 * 60 * 1000, 85));
    pepwaveCache.set('Trailer 840', router(84, 'Trailer 840', true));
    const full = computeTechStatus(840840, { 840840: 6 });
    assert.equal(full.status, 'watch');
    assert.match(full.reason, /Using more power than solar provides: 6 days running, but the battery is holding at 85%/);
    snapshotCache.set(840840, snap(840840, 'Trailer 840', 5 * 60 * 1000, 60));
    assert.equal(computeTechStatus(840840, { 840840: 6 }).status, 'attention');
});

test('a cold battery alone is watch; cold and low, or another alarm, is attention', () => {
    const coldSnap = (soc, extra = {}) => ({ ...snap(850850, 'Trailer 850', 5 * 60 * 1000, soc), battery_temp: 4, alarm_reason: 'Low charge temperature',
        battery: { cold_charge: true, other_alarms: [], alarms: ['Low charge temperature'], bms: { charge_limit_a: 80 } }, ...extra });
    pepwaveCache.set('Trailer 850', router(85, 'Trailer 850', true));
    // Trailer 560's morning: 83%, cells at 39°F
    snapshotCache.set(850850, coldSnap(83));
    assert.deepEqual(computeTechStatus(850850, {}), { status: 'watch', reason: 'Battery cold (39°F): BMS low charge temperature alarm' });
    // run down as well
    snapshotCache.set(850850, coldSnap(35));
    assert.deepEqual(computeTechStatus(850850, {}), { status: 'attention', reason: 'Battery cold (39°F) and at 35%: BMS low charge temperature alarm' });
    // a real alarm beside the cold one
    snapshotCache.set(850850, coldSnap(83, { alarm_reason: 'Low charge temperature, Cell Imbalance', battery: { cold_charge: true, other_alarms: ['Cell Imbalance'], bms: {} } }));
    assert.deepEqual(computeTechStatus(850850, {}), { status: 'attention', reason: 'Battery alarm: Cell Imbalance; Battery cold (39°F): BMS low charge temperature alarm' });
    // a reading from before the battery's own detail was kept: the alarm text is all there is, and it stays an alarm
    snapshotCache.set(850850, { ...snap(850850, 'Trailer 850', 5 * 60 * 1000, 83), alarm_reason: 'High temperature' });
    assert.deepEqual(computeTechStatus(850850, {}), { status: 'attention', reason: 'Battery alarm: High temperature' });
    snapshotCache.delete(850850); pepwaveCache.delete('Trailer 850');
});

test('by default a silent Cerbo with the router online is not flagged: the trailer is up, its power is just not seen', async () => {
    fleetRules.cerbo_silent = 'ignore';
    try {
        const s = silentTelemetryStatus(snap(1, 'x', 5 * 24 * HOUR), { online: true });
        assert.equal(s.status, 'good');
        assert.equal(s.cerbo_silent, true);
        assert.match(s.reason, /Cerbo silent 5d, so power is not monitored/);
        // never reported at all, router online: the same
        assert.equal(silentTelemetryStatus({ site_id: 2, site_name: 'y' }, { online: true }).status, 'good');
        // the router is down too: that is a trailer that has gone dark, whatever the rule
        assert.equal(silentTelemetryStatus(snap(1, 'x', 5 * 24 * HOUR), { online: false }).status, 'offline');
        // it went quiet yesterday with the battery nearly empty: still flagged
        const low = silentTelemetryStatus(snap(1, 'x', 20 * HOUR, 8), { online: true });
        assert.equal(low.status, 'attention');
        assert.ok(!low.cerbo_silent);
        // ...but a low figure from months ago says nothing about today
        assert.equal(silentTelemetryStatus(snap(1, 'x', 90 * 24 * HOUR, 8), { online: true }).status, 'good');

        const quiet = await buildTrailerBoard();
        const r619 = quiet.find(r => r.unit === 'Trailer 619');
        assert.equal(r619.health, 'good');
        assert.equal(r619.cerbo_silent, true);
        assert.equal(r619.soc, null);                                   // no battery figure is made up for it
        const live = quiet.find(r => r.unit === 'Trailer 572');
        assert.equal(live.health, 'good');
        assert.equal(live.cerbo_silent, false);
        assert.equal(quiet.find(r => r.unit === 'Trailer 548').health, 'offline');
    } finally {
        fleetRules.cerbo_silent = 'flag';
    }
});

test('a camera gone from the router makes the trailer need attention; a silent Cerbo is told where its link breaks', async () => {
    const { routerClients } = await import('../state.js');
    const { CAMERA_GRACE_MS } = await import('./routerClients.js');
    const at = Date.now();
    const rec = (mac, kind, extra = {}) => [mac, { mac, kind, connection: 'ethernet', ip: null, ssid: null, signal: null, first_seen: at - 86400000, last_seen: at, ...extra }];
    const cams = (n) => Array.from({ length: n }, (_, i) => rec(`CAM${i}`, 'camera', { ip: `192.168.50.${35 + i}` }));
    const today = new Date(at).toISOString().slice(0, 10);
    const entry = (clients, short) => ({ name: 'x', at, listed: true, clients: new Map(clients), peak: { [today]: clients.filter(c => c[1].kind === 'camera').length }, short_since: short });
    // Trailer 572 (live, healthy): three of its four cameras, for an hour
    routerClients.set(96, entry([...cams(3), rec('CERBO', 'cerbo', { connection: 'wifi', signal: -72 })], at - 2 * CAMERA_GRACE_MS));
    // Trailer 619 (Cerbo silent, router up): all four cameras, the Cerbo on weak Wi-Fi
    routerClients.set(156, entry([...cams(4), rec('CERBO', 'cerbo', { connection: 'wifi', signal: -82, ssid: 'BigView IoT' })], null));
    // Trailer 502 (router only): one camera short, but only for five minutes so far
    routerClients.set(8, entry(cams(3), at - 5 * 60 * 1000));
    fleetRules.cerbo_silent = 'ignore';
    try {
        const b = await buildTrailerBoard();
        const of = (u) => b.find(r => r.unit === u);
        assert.equal(of('Trailer 572').health, 'attention');
        assert.equal(of('Trailer 572').diagnosis, '1 of 4 cameras not connected');
        assert.deepEqual(of('Trailer 572').cameras, { connected: 3, expected: 4, missing: 1 });
        assert.equal(of('Trailer 572').camera_fault, true);
        assert.equal(of('Trailer 619').health, 'good');
        assert.equal(of('Trailer 619').cerbo_silent, true);
        assert.match(of('Trailer 619').diagnosis, /Cerbo silent 23d, so power is not monitored\. The Cerbo is on the router's Wi-Fi at -82 dBm \(weak\) but not reporting$/);
        assert.deepEqual(of('Trailer 619').cameras, { connected: 4, expected: 4, missing: 0 });
        assert.equal(of('Trailer 502').health, 'good');                 // a camera rebooting is not a fault
        assert.equal(of('Trailer 502').camera_fault, false);
        assert.equal(of('Trailer 502').cameras.missing, 1);            // ...though the count is shown
        // a router that is offline says nothing about cameras
        assert.equal(of('Trailer 548').cameras, null);

        fleetRules.camera_missing = 'ignore';
        const quiet = await buildTrailerBoard();
        assert.equal(quiet.find(r => r.unit === 'Trailer 572').health, 'good');
        assert.equal(quiet.find(r => r.unit === 'Trailer 572').cameras.missing, 1);
    } finally {
        fleetRules.cerbo_silent = 'flag'; fleetRules.camera_missing = 'flag';
        routerClients.clear();
    }
});

test('a battery that filled up is not called draining, whatever its midnight readings did', async () => {
    const { dailyEnergy } = await import('../state.js');
    const { computeSocTrend } = await import('./intelligence.js');
    const { daysAgo } = await import('../lib/days.js');
    const day = (n, eod, extra = {}) => [daysAgo(n), { battery_soc_eod: eod, ...extra }];
    // Trailer 559: reaches float every day; its midnight voltage wanders across the flat part of the curve
    dailyEnergy.set(559, Object.fromEntries([day(4, 93), day(3, 86), day(2, 76), day(1, 70, { reached_float: true, battery_soc_peak: 100 })]));
    assert.equal(computeSocTrend(559).declining, false);
    // Trailer 5016: never fills, and ends each day lower
    dailyEnergy.set(5016, Object.fromEntries([day(4, 70), day(3, 64), day(2, 58), day(1, 52, { reached_float: false, battery_soc_peak: 66 })]));
    const t = computeSocTrend(5016);
    assert.equal(t.declining, true);
    assert.equal(Math.round(t.slopePerDay), -6);
    // Days it did not report are not squeezed out: 30 points over six days is 5 a day, and the oldest is too old to use
    dailyEnergy.set(571, Object.fromEntries([day(7, 93), day(3, 76), day(2, 76), day(1, 76)]));
    assert.equal(computeSocTrend(571).declining, false);
    // Two days are not a trend
    dailyEnergy.set(600, Object.fromEntries([day(2, 80), day(1, 60)]));
    assert.equal(computeSocTrend(600), null);
    for (const id of [559, 5016, 571, 600]) dailyEnergy.delete(id);
});

test('a trailer that just went dark shows when its router was last heard from, not when its Cerbo stopped', () => {
    const r = byUnit('Trailer 770')[0];
    assert.equal(r.health, 'offline');
    assert.ok(Math.abs(r.last_seen - (now - HOUR)) < 2000, `last_seen ${(now - r.last_seen) / HOUR} h ago`);
    // ...while a Cerbo that went quiet after its router keeps its own, later time
    assert.ok(now - byUnit('Trailer 548')[0].last_seen < 12 * 24 * HOUR);
});

test('a unit at HQ with a low battery is not ready to deploy', () => {
    const r = byUnit('Trailer 760')[0];
    assert.equal(r.health, 'inactive');
    assert.equal(r.yard.ready, false);
    assert.equal(r.diagnosis, 'Battery at 31%: charge it before it ships');
    assert.equal(summarize(rows).yard_ready, 1);              // Trailer 740 only
});

test('a unit at HQ missing cameras is not ready to deploy, once it has been short for a while', async () => {
    const { routerClients } = await import('../state.js');
    const { CAMERA_GRACE_MS } = await import('./routerClients.js');
    const at = Date.now();
    const today = new Date(at).toISOString().slice(0, 10);
    const cam = (i) => [`CAM${i}`, { mac: `CAM${i}`, kind: 'camera', connection: 'ethernet', ip: `192.168.50.${35 + i}`, first_seen: at - 86400000, last_seen: at }];
    const entry = (n, short) => ({ name: 'x', at, listed: true, clients: new Map(Array.from({ length: n }, (_, i) => cam(i))), peak: { [today]: n }, short_since: short });
    try {
        routerClients.set(74, entry(0, at - 2 * CAMERA_GRACE_MS));
        let r = (await buildTrailerBoard()).find(x => x.unit === 'Trailer 740');
        assert.equal(r.yard.ready, false);
        assert.equal(r.diagnosis, '4 of 4 cameras not connected');
        // a camera that only just dropped (rebooting) does not hold it back
        routerClients.set(74, entry(3, at - 5 * 60 * 1000));
        r = (await buildTrailerBoard()).find(x => x.unit === 'Trailer 740');
        assert.equal(r.yard.ready, true);
        assert.equal(r.diagnosis, 'Ready to deploy');
    } finally {
        routerClients.clear();
    }
});
