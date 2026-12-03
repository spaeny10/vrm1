import { VRM_USER_ID, TRAILER_SPECS, SITES_CACHE_TTL, batteryFor, noteBatteryBuild } from '../config.js';
import {
    snapshotCache, pepwaveCache, gpsCache, trailerJobSiteMap, dailyEnergy,
    socStartOfDay, dbAvailable, pgvectorAvailable, sitesCache, sitesCacheTime, setSitesCache, markVrmPollComplete,
} from '../state.js';
import { hasVrmData } from '../lib/util.js';
import { reconcileRegistry } from './registrySync.js';
import { vrmFetch, extractDiagValue, extractVrmTimestamp } from './vrmClient.js';
import { insertSnapshot, pruneOldData, upsertTrailerAssignment } from '../db.js';
import { isConfigured as isEmbeddingsConfigured } from '../embeddings.js';
import { updateDailyEnergy } from './energy.js';
import { estimateSoc, checkedSoc, socFromVoltage } from './soc.js';
import { readInstallation, shouldRead } from './vrmMeta.js';
import { liveRecords, goneDevices, misreadSolar } from './diag.js';
import { readableRecords, confirmVoltageCheck } from './voltageCheck.js';
import { readBattery, cerboStartedAt } from './battery.js';
import { backfillMeasuredSoc } from './socBackfill.js';
import { daysAgo } from '../lib/days.js';
import { forgetMisreadSolar } from './solarRepair.js';
import { vrmMeta } from '../state.js';
import { fetchSolarIrradiance } from './weather.js';
import { syncOfflineRequests } from './autoRequests.js';
import { computeAlerts, persistAlertHistory, refreshTrailerJobSiteMap } from './alerts.js';
import { generateEmbeddingsAsync } from './embeddingsJob.js';
import { computeYesterdayMetrics } from './analyticsJobs.js';
import { detectGpsChanges } from './geofence.js';
import { refreshMaintStatsCache } from './intelligence.js';

// --- Background polling: VRM ---
export let isPolling = false;
// How the last poll went, for the admin status readout
export const lastVrmPoll = { at: null, installations: 0, read: 0, errors: 0, skipped: 0, seconds: 0, list_read: false };

export async function pollAllSites() {
    if (isPolling) return;
    isPolling = true;
    const startTime = Date.now();
    console.log(`[${new Date().toISOString()}] Polling VRM sites...`);

    try {
        // Re-read the installation list regularly so new Cerbos appear and
        // removed ones drop out without a restart
        // The list is read with its optional fields: when each Cerbo last sent data, its clock, firmware and alarms.
        let listRead = false;
        try {
            setSitesCache(await vrmFetch(`/users/${VRM_USER_ID}/installations?extended=1`));
            listRead = true;
        } catch (err) {
            if (!sitesCache) throw err;
            console.warn(`  VRM installation list refresh failed, using the previous list: ${err.message}`);
        }

        const sites = sitesCache.records || [];
        let successCount = 0;
        let errorCount = 0;

        if (listRead) {
            vrmMeta.clear();
            for (const s of sites) { const m = readInstallation(s); if (m) vrmMeta.set(m.site_id, m); }
        }
        // A Cerbo that has sent nothing since it was last read is not read again: VRM would only serve the
        // same readings. With the list unread, everything is read as before.
        const toRead = sites.filter(s => shouldRead(snapshotCache.get(s.idSite), listRead ? vrmMeta.get(s.idSite) : null));
        const skipped = sites.length - toRead.length;

        for (let i = 0; i < toRead.length; i += 3) {
            const batch = toRead.slice(i, i + 3);
            const promises = batch.map(async (site) => {
                try {
                    const diagRes = await vrmFetch(
                        `/installations/${site.idSite}/diagnostics?count=200`
                    );
                    // Only what is current: VRM still lists devices that were unplugged or replaced, with their last values
                    const allRecords = diagRes?.records || [];
                    // ...and a battery monitor the Cerbo itself has stopped using is not read either: the voltage is
                    // then the Cerbo's own, and what only the monitor knows (current, its percentage) is unknown
                    const readable = readableRecords(liveRecords(allRecords));
                    const records = readable.records;
                    const gone = goneDevices(allRecords);
                    // Solar that was being read from a dead charger: the stored figures are blanked, once
                    const misread = misreadSolar(allRecords);
                    if (misread) await forgetMisreadSolar(site.idSite, site.name, misread);

                    const yieldToday = extractDiagValue(records, 'YT');
                    const yieldYesterday = extractDiagValue(records, 'YY');
                    const before = snapshotCache.get(site.idSite);
                    const voltageCheck = confirmVoltageCheck(readable.check, before?.voltage_check);
                    const monitorOut = voltageCheck?.issue === 'monitor_out';

                    const consumedAh = extractDiagValue(records, 'CE');
                    const batteryVoltage = extractDiagValue(records, 'V') ?? extractDiagValue(records, 'bv');

                    // Extended diagnostics for richer AI analysis
                    let dcLoadW = extractDiagValue(records, 'Pc');  // DC load power (watts)
                    const loadCurrent = extractDiagValue(records, 'IL');
                    const loadState = extractDiagValue(records, 'LOAD');
                    // Which battery this is and what it says about itself (services/battery.js)
                    const battery = readBattery(records, allRecords);
                    if (battery.build) noteBatteryBuild(site.name, battery.build);
                    // The names VRM really uses: the charger's lifetime counter, its error, how it is tracking,
                    // and alarms the battery or charger has raised itself
                    const lifetimeYieldKwh = extractDiagValue(records, 'H19') ?? extractDiagValue(records, 'YU');
                    const alarmReason = battery.alarms.length ? battery.alarms.join(', ') : null;
                    const errorCode = battery.charger_error;
                    const inverterMode = extractDiagValue(records, 'MODE');
                    const mpptState = extractDiagValue(records, 'MPPT');
                    const firmwareVersion = allRecords.find(r => r.Device === 'Gateway' && r.code === 'v')?.rawValue ?? extractDiagValue(records, 'FW');
                    const timeToGoMin = extractDiagValue(records, 'TTG');

                    // GPS: IC2 Peplink is the sole source (populated in pollIc2Devices)

                    // Battery power: P (from BMV) or derive from V × I
                    const solarW = extractDiagValue(records, 'ScW') ?? extractDiagValue(records, 'Pdc');
                    let battPower = extractDiagValue(records, 'P');
                    if (battPower === null && batteryVoltage !== null) {
                        const battCurrent = extractDiagValue(records, 'I') ?? extractDiagValue(records, 'bc');
                        if (battCurrent !== null) battPower = Math.round(batteryVoltage * battCurrent);
                    }

                    // Derive DC load if Pc not available: load = solar - battery_power
                    if (dcLoadW === null) {
                        if (solarW !== null && battPower !== null) {
                            dcLoadW = Math.round(Math.max(0, solarW - battPower));
                        } else if (loadCurrent !== null && batteryVoltage !== null) {
                            dcLoadW = Math.round(Math.abs(loadCurrent) * batteryVoltage);
                        }
                    }

                    const vrmTs = extractVrmTimestamp(allRecords);

                    // The percentage. On the newer build it is the measured one (the Cerbo's own battery figure, which
                    // is what VRM shows). On the standard build it is the BMS's own, held to the pack voltage at the
                    // two ends of the curve (soc.js checkedSoc). Only with no BMS figure at all is it OMNI's own, from
                    // the pack voltage.
                    const reportedSoc = extractDiagValue(records, 'bs') ?? extractDiagValue(records, 'SOC');
                    const measuredSoc = battery.measured_soc;
                    const chargeState = extractDiagValue(records, 'ScS');
                    const bmsSoc = measuredSoc != null || monitorOut ? null
                        : checkedSoc(reportedSoc, { voltage: batteryVoltage, powerW: battPower, chargeState });
                    // With the monitor out nothing measures the battery's current. Solar is the most that can be going
                    // in, so it bounds how fast the figure may rise. A figure worked out from the other voltage is not carried on.
                    const sameSource = !!before && (before.voltage_check?.issue === 'monitor_out') === monitorOut;
                    const ownSoc = measuredSoc != null || bmsSoc != null ? null : estimateSoc(
                        { voltage: batteryVoltage, powerW: monitorOut ? solarW : battPower, chargeState },
                        sameSource && before.soc_from === 'voltage' ? { soc: before.battery_soc, at: before.timestamp } : null,
                        Date.now(), batteryFor(site.name).total_wh);

                    const snapshot = {
                        site_id: site.idSite,
                        site_name: site.name,
                        timestamp: Date.now(),
                        vrm_timestamp: vrmTs,
                        battery_soc: measuredSoc ?? bmsSoc ?? ownSoc ?? reportedSoc,
                        battery_soc_reported: reportedSoc,
                        soc_from: measuredSoc != null ? 'measured' : ownSoc != null ? 'voltage' : 'bms',
                        // What the pack voltage alone would say, for comparison (not shown as the percentage)
                        soc_voltage: socFromVoltage(batteryVoltage),
                        // The battery itself: build, modules, cells, health, and the shunt beside the BMS
                        battery,
                        max_power_today_w: extractDiagValue(records, 'MCPT'),
                        // how the charger is tracking: 0 off, 1 held back by a voltage or current limit, 2 at the panels' best point
                        mppt_mode: extractDiagValue(records, 'ScMm'),
                        pv_voltage: extractDiagValue(records, 'PVV'),
                        cerbo_started_at: cerboStartedAt(allRecords),
                        battery_voltage: batteryVoltage,
                        battery_current: extractDiagValue(records, 'I') ?? extractDiagValue(records, 'bc'),
                        battery_temp: extractDiagValue(records, 'BT') ?? extractDiagValue(records, 'bT'),
                        battery_power: battPower,
                        solar_watts: extractDiagValue(records, 'ScW') ?? extractDiagValue(records, 'Pdc'),
                        solar_yield_today: yieldToday,
                        solar_yield_yesterday: yieldYesterday,
                        charge_state: extractDiagValue(records, 'ScS'),
                        consumed_ah: consumedAh,
                        // Extended diagnostics
                        dc_load_watts: dcLoadW,
                        load_current: loadCurrent,
                        load_state: loadState,
                        lifetime_yield_kwh: lifetimeYieldKwh,
                        alarm_reason: alarmReason,
                        error_code: errorCode,
                        inverter_mode: inverterMode,
                        mppt_state: mpptState,
                        firmware_version: firmwareVersion,
                        // A BMS with no estimate sends 0: that is not "empty now"
                        time_to_go_min: timeToGoMin > 0 ? timeToGoMin : null,
                        // Devices VRM lists for this Cerbo that have stopped sending, with nothing in their place
                        devices_gone: gone.filter(g => !g.replaced && (g.device === 'Solar Charger' || g.device === 'Battery Monitor')),
                        // The battery monitor and the solar charger disagree about the battery (services/voltageCheck.js)
                        voltage_check: voltageCheck,
                    };

                    snapshotCache.set(site.idSite, snapshot);
                    // The first time a trailer is seen to be the newer build, what was stored for it from voltage
                    // is replaced with the measured figure VRM kept (once, in the background)
                    if (dbAvailable && snapshot.soc_from === 'measured') backfillMeasuredSoc(site.idSite, site.name).catch(err => console.warn(`  ${site.name}: measured-percentage backfill failed: ${err.message}`));

                    // VRM keeps serving a silent Cerbo's last readings. Keep them in
                    // the cache (they tell us how long it has been quiet and what the
                    // battery was at), but don't record them as today's history.
                    const live = hasVrmData(snapshot);

                    // Compute today's expected yield (weather-based) and store with daily energy
                    let expectedYieldWh = null;
                    const gpsForYield = live ? gpsCache.get(site.idSite) : null;
                    if (gpsForYield) {
                        try {
                            const wx = await fetchSolarIrradiance(gpsForYield.latitude, gpsForYield.longitude);
                            const psh = wx?.peak_sun_hours ?? 5;
                            expectedYieldWh = Math.round(TRAILER_SPECS.solar.total_watts * psh * TRAILER_SPECS.solar.system_efficiency);
                        } catch { }
                    }

                    if (live) updateDailyEnergy(site.idSite, site.name, yieldToday, consumedAh, batteryVoltage, snapshot.battery_soc, dcLoadW, loadCurrent, expectedYieldWh, yieldYesterday);

                    if (live && yieldYesterday !== null) {
                        const yestStr = daysAgo(1);
                        if (!dailyEnergy.has(site.idSite)) dailyEnergy.set(site.idSite, {});
                        const siteData = dailyEnergy.get(site.idSite);
                        if (!siteData[yestStr]) {
                            siteData[yestStr] = {
                                site_name: site.name,
                                yield_wh: yieldYesterday * 1000,
                                consumed_wh: null,
                                expected_yield_wh: expectedYieldWh, // approximate — today's weather as proxy
                                updated: Date.now(),
                            };
                        }
                    }

                    if (dbAvailable && live) {
                        try {
                            await insertSnapshot({
                                ...snapshot,
                                raw_battery: {
                                    alarm_reason: alarmReason,
                                    error_code: errorCode,
                                    load_current: loadCurrent,
                                    load_state: loadState,
                                    dc_load_watts: dcLoadW,
                                    inverter_mode: inverterMode,
                                    reported_soc: reportedSoc,
                                    soc_from: snapshot.soc_from,
                                    soh: battery.bms?.soh ?? null,
                                    cell_min_v: battery.bms?.min_cell_v ?? null,
                                    cell_max_v: battery.bms?.max_cell_v ?? null,
                                    shunt_soc: battery.shunt?.soc ?? null,
                                },
                                raw_solar: {
                                    mppt_state: mpptState,
                                    lifetime_yield_kwh: lifetimeYieldKwh,
                                    firmware_version: firmwareVersion,
                                },
                            });
                        } catch (dbErr) { /* in memory */ }
                    }
                    if (dbAvailable) {
                        // Persist trailer assignment (GPS comes from IC2, pass null to preserve existing)
                        try {
                            await upsertTrailerAssignment(site.idSite, site.name, null, null);
                        } catch (dbErr) { /* non-critical */ }
                    }

                    successCount++;
                } catch (err) {
                    errorCount++;
                    console.error(`  Error polling site ${site.name}: ${err.message}`);
                }
            });
            await Promise.all(promises);
            if (i + 3 < toRead.length) {
                await new Promise(r => setTimeout(r, 1200));
            }
        }

        // Evict snapshots for sites no longer in VRM
        const activeSiteIds = new Set(sites.map(s => s.idSite));
        for (const cachedId of snapshotCache.keys()) {
            if (!activeSiteIds.has(cachedId)) {
                snapshotCache.delete(cachedId);
                gpsCache.delete(cachedId);      // clean up associated GPS
                dailyEnergy.delete(cachedId);    // clean up associated energy
            }
        }

        markVrmPollComplete();

        if (dbAvailable) {
            try { await pruneOldData(); } catch (e) { /* ignore */ }
            // Refresh trailer-to-job-site mapping for alert emails
            try { await refreshTrailerJobSiteMap(); } catch (e) { /* ignore */ }
            // Refresh maintenance stats for health grades
            try { await refreshMaintStatsCache(); } catch (e) { /* ignore */ }
            // One roster for everything that follows; repair the registry when the picture is complete
            try { await reconcileRegistry(); } catch (e) { console.warn('  Registry reconcile failed:', e.message); }
            // Help desk: open, reopen or close requests for trailers that went offline or came back
            syncOfflineRequests().catch(err => console.error('  Offline requests failed:', err.message));
        }

        const currentAlerts = computeAlerts();
        const alertCount = currentAlerts.length;
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        Object.assign(lastVrmPoll, { at: Date.now(), installations: sites.length, read: successCount, errors: errorCount, skipped, seconds: Number(elapsed), list_read: listRead });
        console.log(`  VRM poll complete: ${successCount} ok, ${errorCount} errors, ${skipped} with nothing new, in ${elapsed}s (cache: ${snapshotCache.size} sites, energy alerts: ${alertCount})`);

        // Persist alert history to DB (async, don't block)
        if (dbAvailable) {
            persistAlertHistory(currentAlerts).catch(err =>
                console.error('  Alert history persistence failed:', err.message)
            );
        }

        // Auto-generate embeddings for new data (async, don't block)
        if (dbAvailable && pgvectorAvailable && isEmbeddingsConfigured() && snapshotCache.size > 0) {
            generateEmbeddingsAsync().catch(err =>
                console.error('  Background embedding generation failed:', err.message)
            );
        }

        // GPS change detection runs continuously during polling
        if (dbAvailable && gpsCache.size > 0) {
            detectGpsChanges().catch(err =>
                console.error('  GPS change detection failed:', err.message)
            );
        }

        // Lazy analytics: compute yesterday's daily metrics
        computeYesterdayMetrics();
    } catch (err) {
        console.error('  VRM poll error:', err.message);
    } finally {
        isPolling = false;
    }
}
