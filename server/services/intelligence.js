import { TRAILER_SPECS, batteryFor, SOLAR_SCORE_DEFAULTS, VRM_STALE_MS, CERBO_SILENT_ATTENTION_MS, DEFICIT_URGENT_BELOW_SOC } from '../config.js';
import {
    snapshotCache, pepwaveCache, dailyEnergy, gpsCache, trailerJobSiteMap,
    socStartOfDay, solarScoreConfig, dbAvailable, geofenceAlerts, maintStatsCache, fleetRules, FLEET_RULE_CHOICES,
} from '../state.js';
import { getSetting, getDailyEnergy, getMaintenanceStatsBySite } from '../db.js';
import { fetchSolarIrradiance, computeAstronomicalPSH } from './weather.js';
import { addDays } from '../lib/days.js';
import { voltageIssueText } from './voltageCheck.js';
import { batteryFindings, coldChargeFinding } from './battery.js';
import { fmtTempF, hasVrmData, todayStr, extractMpptState, mpptStateToString, getPepwaveForTrailer, findPepwaveByName, formatAge } from '../lib/util.js';

// Refresh the per-trailer maintenance stats used by computeHealthGrade.
// Called after each VRM poll cycle (computeHealthGrade itself is sync).
export async function refreshMaintStatsCache() {
    if (!dbAvailable) return;
    try {
        const rows = await getMaintenanceStatsBySite();
        maintStatsCache.clear();
        for (const r of rows) {
            maintStatsCache.set(r.site_id, {
                open_count: parseInt(r.open_count) || 0,
                overdue_count: parseInt(r.overdue_count) || 0,
                emergency_30d: parseInt(r.emergency_30d) || 0,
            });
        }
    } catch (err) {
        console.error('  Maintenance stats cache refresh failed:', err.message);
    }
}

export async function loadFleetRules() {
    if (!dbAvailable) return;
    try {
        for (const [key, choices] of Object.entries(FLEET_RULE_CHOICES)) {
            const val = await getSetting(`rule_${key}`, null);
            if (choices.includes(val)) fleetRules[key] = val;
        }
    } catch (err) {
        console.log('Fleet rules: using defaults', err.message);
    }
}

export async function loadSolarScoreConfig() {
    if (!dbAvailable) return;
    try {
        for (const key of Object.keys(SOLAR_SCORE_DEFAULTS)) {
            const val = await getSetting(`solar_${key}`, null);
            if (val !== null) solarScoreConfig[key] = parseFloat(val);
        }
        console.log('Solar score config loaded:', solarScoreConfig);
    } catch (err) {
        console.log('Solar score config: using defaults', err.message);
    }
}

// ============================================================
// Trailer Intelligence Computation (spec + location aware)
// ============================================================
export async function computeTrailerIntelligence(siteId) {
    const snapshot = snapshotCache.get(siteId);
    if (!snapshot || !hasVrmData(snapshot)) return null;

    const specs = TRAILER_SPECS;
    const battery = batteryFor(snapshot.site_name);        // the bank this trailer carries

    // --- Location & Weather ---
    const gps = gpsCache.get(siteId);
    let weather = null;
    if (gps) {
        try { weather = await fetchSolarIrradiance(gps.latitude, gps.longitude); } catch { }
    }
    const peakSunHours = weather?.peak_sun_hours ?? 5; // fallback to 5h US average

    // --- Location-adjusted expected yield ---
    const expectedDailyYieldWh = specs.solar.total_watts * peakSunHours * specs.solar.system_efficiency;

    // --- Solar Score (yesterday's completed day, not today's moving target) ---
    // Today's solar is OMNI's own count for the fleet's day; the trailer's counter only when there is none yet
    const countedTodayWh = (dailyEnergy.get(siteId) || {})[todayStr()]?.yield_wh ?? null;
    const actualYieldTodayWh = countedTodayWh ?? (snapshot.solar_yield_today !== null ? snapshot.solar_yield_today * 1000 : null);
    const todayLiveScore = (actualYieldTodayWh !== null && expectedDailyYieldWh > 0)
        ? Math.round((actualYieldTodayWh / expectedDailyYieldWh) * 1000) / 10
        : null;

    // --- Panel performance (instantaneous) ---
    const panelPerformance = snapshot.solar_watts !== null
        ? Math.round((snapshot.solar_watts / specs.solar.total_watts) * 1000) / 10
        : null;

    // --- Historical data from dailyEnergy ---
    const siteEnergy = dailyEnergy.get(siteId) || {};
    const today = todayStr();
    const pastDays = Object.entries(siteEnergy)
        .filter(([d]) => d < today)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 7);

    let avgDailyConsumptionWh = null;
    if (pastDays.length > 0) {
        const consumptionValues = pastDays.map(([, i]) => i.consumed_wh).filter(v => v !== null && v > 0);
        if (consumptionValues.length > 0) {
            avgDailyConsumptionWh = Math.round(consumptionValues.reduce((s, v) => s + v, 0) / consumptionValues.length);
        }
    }
    // Fallback: use today's estimated consumption if no historical data yet
    if (avgDailyConsumptionWh === null) {
        const todayData = siteEnergy[today];
        if (todayData?.consumed_wh !== null && todayData?.consumed_wh > 0) {
            avgDailyConsumptionWh = Math.round(todayData.consumed_wh);
        }
    }

    let avgDailyYieldWh = null;
    if (pastDays.length > 0) {
        const yieldValues = pastDays.map(([, i]) => i.yield_wh).filter(v => v !== null && v > 0);
        if (yieldValues.length > 0) {
            avgDailyYieldWh = Math.round(yieldValues.reduce((s, v) => s + v, 0) / yieldValues.length);
        }
    }

    // --- 7-day average score: per-day scores using each day's stored expected yield ---
    // A day that ended with the battery full says nothing about the panels:
    // the charger had nowhere to put the power, so it throttled. Those days
    // are left out, whatever time of day we happen to be looking.
    const cfg = solarScoreConfig;
    // "Full" is how high the battery got that day (the reading at midnight is hours of load later)
    const endedFull = (d) => (d?.battery_soc_peak ?? d?.battery_soc_eod) != null && (d.battery_soc_peak ?? d.battery_soc_eod) >= cfg.throttle_soc_threshold;
    const fullBatteryDays = pastDays.filter(([, d]) => endedFull(d)).length;
    let avg7dScore = null;
    if (pastDays.length > 0) {
        const dayScores = pastDays
            .filter(([, d]) => d.yield_wh != null && d.yield_wh > 0 && !endedFull(d))
            .map(([, d]) => {
                const exp = d.expected_yield_wh || expectedDailyYieldWh;
                return exp > 0 ? (d.yield_wh / exp) * 100 : null;
            })
            .filter(v => v !== null);
        if (dayScores.length > 0) {
            avg7dScore = Math.round(dayScores.reduce((s, v) => s + v, 0) / dayScores.length * 10) / 10;
        }
    }

    // --- Yesterday's score (primary — uses yesterday's stored expected yield) ---
    const yesterdayEntry = pastDays.length > 0 ? pastDays[0] : null; // pastDays sorted newest-first
    const yesterdayYieldWh = yesterdayEntry ? yesterdayEntry[1].yield_wh : null;
    const yesterdayExpectedWh = yesterdayEntry?.[1]?.expected_yield_wh || expectedDailyYieldWh;
    const solarScore = (yesterdayYieldWh !== null && yesterdayExpectedWh > 0)
        ? Math.round((yesterdayYieldWh / yesterdayExpectedWh) * 1000) / 10
        : todayLiveScore; // fallback to today's live score if no yesterday data

    // --- Throttle-aware solar score adjustment ---
    // Victron MPPT charge states: 0=Off, 1=Low power, 2=Fault, 3=Bulk, 4=Absorption,
    // 5=Float, 6=Storage, 7=Equalize, 252=External control
    // When in Float/Storage/Idle, the MPPT throttles production — yield is artificially low.
    const yesterdayFull = endedFull(yesterdayEntry?.[1]);
    const chargeState = snapshot.charge_state;
    const csNum = typeof chargeState === 'string' ? parseInt(chargeState, 10) : chargeState;
    const isThrottled = (typeof csNum === 'number' && !isNaN(csNum) && (csNum === 5 || csNum === 6))
        || (typeof chargeState === 'string' && /float|idle|storage|external/i.test(chargeState));
    const isHighSoc = snapshot.battery_soc !== null && snapshot.battery_soc >= cfg.throttle_soc_threshold;

    let adjustedSolarScore = solarScore;
    let scoreAdjustmentReason = null;

    if (((isThrottled && isHighSoc) || yesterdayFull) && solarScore !== null && solarScore < cfg.score_excellent) {
        // Use best estimate: raw score, 7-day average, or panel-health indicator
        const panelHealthScore = (panelPerformance !== null && panelPerformance > cfg.throttle_panel_min_pct)
            ? cfg.score_excellent : 0;
        const bestEstimate = Math.max(solarScore, avg7dScore ?? 0, panelHealthScore);

        if (bestEstimate > solarScore) {
            adjustedSolarScore = Math.min(Math.round(bestEstimate * 10) / 10, 100);
            scoreAdjustmentReason = 'throttled_full_battery';
        }

        // Floor: if SOC >= floor threshold and still below floor score
        if ((snapshot.battery_soc >= cfg.throttle_floor_soc || yesterdayFull) && adjustedSolarScore < cfg.throttle_floor_score) {
            adjustedSolarScore = cfg.throttle_floor_score;
            scoreAdjustmentReason = 'full_battery_floor';
        }
    }

    // --- Days of autonomy ---
    const currentStoredWh = snapshot.battery_soc !== null ? Math.round(battery.total_wh * snapshot.battery_soc / 100) : null;
    const daysOfAutonomy = (currentStoredWh !== null && avgDailyConsumptionWh !== null && avgDailyConsumptionWh > 0)
        ? Math.round((currentStoredWh / avgDailyConsumptionWh) * 10) / 10
        : null;

    // --- Predictive: days until SOC hits critical threshold ---
    const criticalSocPct = battery.min_soc_threshold; // 20%
    const usableAboveCriticalWh = snapshot.battery_soc !== null && avgDailyConsumptionWh !== null && avgDailyConsumptionWh > 0
        ? Math.max(0, (snapshot.battery_soc - criticalSocPct) * battery.total_wh / 100)
        : null;
    const predictedDaysToCritical = usableAboveCriticalWh !== null && avgDailyConsumptionWh > 0
        ? Math.round((usableAboveCriticalWh / avgDailyConsumptionWh) * 10) / 10
        : null;

    // --- Charge time estimate ---
    const remainingToFullWh = snapshot.battery_soc !== null ? Math.round(battery.total_wh * (1 - snapshot.battery_soc / 100)) : null;
    const currentSolarW = snapshot.solar_watts || 0;
    const chargeTimeHours = (remainingToFullWh !== null && currentSolarW > 50)
        ? Math.round((remainingToFullWh / currentSolarW) * 10) / 10
        : null;

    // --- Battery temp status ---
    const bt = snapshot.battery_temp;
    const batteryTempStatus = bt !== null
        ? (bt > 45 ? 'critical' : bt > 35 ? 'warning' : bt < 5 ? 'cold' : 'normal')
        : null;

    // --- Energy balance today ---
    const todayEnergy = siteEnergy[today] || {};
    const todayYieldWh = todayEnergy.yield_wh ?? actualYieldTodayWh;
    const todayConsumedWh = todayEnergy.consumed_wh ?? null;
    const energyBalanceWh = (todayYieldWh !== null && todayConsumedWh !== null) ? Math.round(todayYieldWh - todayConsumedWh) : null;

    return {
        site_id: siteId,
        site_name: snapshot.site_name,
        timestamp: snapshot.vrm_timestamp || snapshot.timestamp,
        specs: {
            solar_capacity_w: specs.solar.total_watts,
            battery_capacity_wh: battery.total_wh,
            usable_capacity_wh: battery.usable_wh,
        },
        location: {
            latitude: gps?.latitude ?? null,
            longitude: gps?.longitude ?? null,
            peak_sun_hours: peakSunHours,
            cloud_cover_pct: weather?.cloud_cover_pct ?? null,
            sunshine_hours: weather?.sunshine_hours ?? null,
            data_source: weather?.data_source ?? 'default',
            expected_daily_yield_wh: Math.round(expectedDailyYieldWh),
        },
        solar: {
            score: adjustedSolarScore,
            raw_score: solarScore,
            score_label: adjustedSolarScore !== null
                ? (adjustedSolarScore >= cfg.score_excellent ? 'Excellent'
                    : adjustedSolarScore >= cfg.score_good ? 'Good'
                        : adjustedSolarScore >= cfg.score_fair ? 'Fair' : 'Poor')
                : null,
            throttled: isThrottled,
            score_adjustment_reason: scoreAdjustmentReason,
            full_battery_days: fullBatteryDays,
            today_live_score: todayLiveScore,
            panel_performance_pct: panelPerformance,
            current_watts: snapshot.solar_watts,
            yield_today_wh: actualYieldTodayWh !== null ? Math.round(actualYieldTodayWh) : null,
            yield_yesterday_wh: yesterdayYieldWh !== null ? Math.round(yesterdayYieldWh) : null,
            expected_yesterday_wh: Math.round(yesterdayExpectedWh),
            avg_7d_yield_wh: avgDailyYieldWh,
            avg_7d_score: avg7dScore,
        },
        battery: {
            soc_pct: snapshot.battery_soc,
            stored_wh: currentStoredWh,
            remaining_to_full_wh: remainingToFullWh,
            days_of_autonomy: daysOfAutonomy,
            charge_time_hours: chargeTimeHours,
            temp_status: batteryTempStatus,
            temp_celsius: snapshot.battery_temp,
        },
        energy: {
            today_yield_wh: todayYieldWh !== null ? Math.round(todayYieldWh) : null,
            today_consumed_wh: todayConsumedWh !== null ? Math.round(todayConsumedWh) : null,
            today_balance_wh: energyBalanceWh,
            avg_daily_consumption_wh: avgDailyConsumptionWh,
        },
        predictive: {
            days_to_critical: predictedDaysToCritical,
            critical_soc_pct: criticalSocPct,
            warning_threshold_days: 3,
            status: predictedDaysToCritical !== null
                ? (predictedDaysToCritical <= 1 ? 'critical' : predictedDaysToCritical <= 3 ? 'warning' : 'ok')
                : null,
        },
    };
}

export function computeHealthGrade(siteId) {
    const snapshot = snapshotCache.get(siteId);
    if (!snapshot) return null;

    let totalScore = 0;
    let weights = 0;
    const cfg = solarScoreConfig;

    // Solar performance (25%) — use weather-adjusted expected yield + throttle compensation
    const siteEnergy = dailyEnergy.get(siteId) || {};
    const today = todayStr();
    const pastDays = Object.entries(siteEnergy)
        .filter(([d]) => d < today)
        .sort(([a], [b]) => b.localeCompare(a))
        .slice(0, 7);
    if (pastDays.length > 0) {
        // Per-day scores using each day's stored expected yield (weather-adjusted)
        const dayScores = pastDays
            .filter(([, d]) => d.yield_wh != null && d.yield_wh > 0)
            .map(([, d]) => {
                const exp = d.expected_yield_wh || null;
                return exp > 0 ? Math.min(100, (d.yield_wh / exp) * 100) : null;
            })
            .filter(v => v !== null);
        if (dayScores.length > 0) {
            let solarPct = dayScores.reduce((s, v) => s + v, 0) / dayScores.length;

            // Throttle compensation: if batteries are full, low yield is expected (MPPT throttled)
            const csNum = typeof snapshot.charge_state === 'string' ? parseInt(snapshot.charge_state, 10) : snapshot.charge_state;
            const isThrottled = (typeof csNum === 'number' && !isNaN(csNum) && (csNum === 5 || csNum === 6))
                || (typeof snapshot.charge_state === 'string' && /float|idle|storage|external/i.test(snapshot.charge_state));
            const isHighSoc = snapshot.battery_soc !== null && snapshot.battery_soc >= cfg.throttle_soc_threshold;

            if (isThrottled && isHighSoc && solarPct < cfg.score_excellent) {
                solarPct = Math.max(solarPct, cfg.throttle_floor_score);
            }

            totalScore += solarPct * 0.25;
            weights += 0.25;
        }
    }

    // Battery SOC (30%) — this is the strongest indicator of system health
    if (snapshot.battery_soc !== null) {
        totalScore += Math.min(100, snapshot.battery_soc) * 0.30;
        weights += 0.30;
    }

    // Autonomy proxy (15%) — tiered scoring based on SOC levels
    if (snapshot.battery_soc !== null) {
        const autonomyScore = snapshot.battery_soc >= 60 ? 100 : snapshot.battery_soc >= 30 ? 60 : snapshot.battery_soc >= 15 ? 30 : 10;
        totalScore += autonomyScore * 0.15;
        weights += 0.15;
    }

    // Network status (15%)
    const pw = getPepwaveForTrailer({ site_name: snapshot.site_name, ic2_device_id: null, site_id: siteId });
    let networkScore = 50; // default if no data
    if (pw) {
        const bars = pw.cellular?.signal_bar ?? pw.signal_bar ?? null;
        networkScore = pw.online ? (bars >= 3 ? 100 : bars >= 1 ? 60 : 30) : 0;
    }
    totalScore += networkScore * 0.15;
    weights += 0.15;

    // Maintenance / system health (15%) — from real maintenance history when
    // available: overdue work drags hardest, open logs and recent emergencies
    // also count. Trailers with no maintenance history keep the legacy 85 so
    // existing grades don't shift.
    const maint = maintStatsCache.get(siteId);
    const maintScore = maint
        ? Math.max(0, Math.min(100, 100 - 35 * maint.overdue_count - 10 * maint.open_count - 15 * Math.min(maint.emergency_30d, 1)))
        : 85;
    totalScore += maintScore * 0.15;
    weights += 0.15;

    const score = weights > 0 ? Math.round(totalScore / weights) : null;
    const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
    const color = score >= 90 ? '#27ae60' : score >= 75 ? '#16a085' : score >= 60 ? '#d4a017' : score >= 40 ? '#f39c12' : '#c0392b';

    return { grade, score, color };
}

// ============================================================
// Tech Status — Actionable 3-state status for field techs
// ============================================================
// Status for a trailer without live VRM data. A router-only unit (no VRM
// installation) is fine while its router is online. But a trailer that HAS a
// Cerbo in VRM and has gone quiet is a fault even when the router is online:
// the router being up means the trailer has power and internet, so the
// silent Cerbo is what needs fixing. Returns offline | attention | watch | good.
export function silentTelemetryStatus(snapshot, pw, now = Date.now()) {
    if (!snapshot) {
        return pw?.online
            ? { status: 'good', reason: 'Network only — no Cerbo in VRM' }
            : { status: 'offline', reason: 'Router offline — no Cerbo in VRM' };
    }
    const lastTs = snapshot.vrm_timestamp || null;
    if (!pw) {
        // A Cerbo with no router on record: all we can say is how long it has been quiet
        return { status: 'offline', reason: lastTs ? `Cerbo silent ${formatAge(now - lastTs)} — no router linked` : 'Cerbo has never reported — no router linked' };
    }
    if (!pw.online) {
        return { status: 'offline', reason: 'No data from trailer — router and Cerbo silent' };
    }
    // The Cerbo's own link is a known nuisance on this fleet. With the router online the trailer has
    // power and a connection, so unless the rule says otherwise it is not a fault: just a trailer
    // whose battery and solar can't be seen.
    const quiet = fleetRules.cerbo_silent === 'ignore';
    if (!lastTs) {
        return quiet
            ? { status: 'good', reason: 'Router online. The Cerbo has never reported, so power is not monitored', cerbo_silent: true }
            : { status: 'attention', reason: 'Router online, but the Cerbo has never reported to VRM' };
    }
    const age = now - lastTs;
    if (age <= VRM_STALE_MS) {
        // Fresh upload with no battery/solar fields: the Cerbo sees no devices
        return { status: 'attention', reason: 'Cerbo reporting, but no battery or solar data' };
    }
    const lastSoc = snapshot.battery_soc;
    const lowSoc = lastSoc != null && lastSoc <= 30;
    // One exception even when silent Cerbos are not flagged: it went quiet in the last two days with the
    // battery low (30% or under). That is a trailer that may be about to go dark, not a Wi-Fi quirk.
    if (quiet && !(lowSoc && age < 48 * 3600 * 1000)) {
        return { status: 'good', reason: `Router online. Cerbo silent ${formatAge(age)}, so power is not monitored`, cerbo_silent: true };
    }
    const reasons = [`Cerbo silent ${formatAge(age)} — router online, check Cerbo link`];
    if (lowSoc) reasons.push(`last SOC ${Math.round(lastSoc)}%`);
    const status = (age >= CERBO_SILENT_ATTENTION_MS || lowSoc) ? 'attention' : 'watch';
    return { status, reason: reasons.join('; ') };
}

export function computeTechStatus(siteId, alertsMap) {
    const snapshot = snapshotCache.get(siteId);
    const pw = findPepwaveByName(snapshot?.site_name);

    // No live VRM data. Tech status has no "offline" state, so it maps to attention.
    if (!snapshot || !hasVrmData(snapshot)) {
        const s = silentTelemetryStatus(snapshot, pw);
        return { status: s.status === 'offline' ? 'attention' : s.status, reason: s.reason };
    }

    const soc = snapshot.battery_soc;
    const reasons = [];

    // --- NEEDS ATTENTION triggers ---

    // Active alarm or error from VRM. The BMS's low charge temperature alarm is taken on its own below:
    // a cold morning is not a trailer in trouble.
    const otherAlarms = snapshot.battery?.other_alarms ? snapshot.battery.other_alarms.join(', ') : snapshot.alarm_reason;
    if (otherAlarms) {
        reasons.push(`Battery alarm: ${otherAlarms}`);
    }
    const cold = coldChargeFinding(snapshot.battery, soc, snapshot.battery_temp != null ? fmtTempF(snapshot.battery_temp) : null);
    if (cold?.level === 'attention') reasons.push(cold.text);
    if (snapshot.error_code) {
        reasons.push(`Solar charger error: ${snapshot.error_code}`);
    }

    // Critical SOC
    if (soc !== null && soc < 20) {
        reasons.push(`Battery critically low: ${soc.toFixed(0)}%`);
    }

    // Battery overheating (LiFePO4 charging is unsafe above ~45°C)
    if (snapshot.battery_temp != null && snapshot.battery_temp >= 45) {
        reasons.push(`Battery hot: ${fmtTempF(snapshot.battery_temp)}`);
    }

    // What the battery says about itself: a module that has dropped out
    reasons.push(...batteryFindings(snapshot.battery).attention);

    // A device the Cerbo has stopped hearing from, with nothing in its place. Its last values are no
    // longer read, so say what is missing instead of showing nothing.
    const gone = snapshot.devices_gone || [];
    const lostSolar = gone.find(g => g.device === 'Solar Charger');
    const lostBattery = gone.find(g => g.device === 'Battery Monitor');
    if (lostSolar) reasons.push(`Solar charger stopped reporting to the Cerbo ${formatAge(lostSolar.hours_behind * 3600000)} ago, so solar can't be seen`);

    // Energy deficit streak >= 5 days — urgent only once the battery is
    // actually being drawn down. At 80%+ it's a trend to watch, not a dispatch.
    const deficitStreak = alertsMap?.[siteId] ?? 0;
    const deficitUrgent = soc === null || soc < DEFICIT_URGENT_BELOW_SOC;
    if (deficitStreak >= 5 && deficitUrgent) {
        reasons.push(`Using more power than solar provides: ${deficitStreak} days running`);
    }

    // SOC declining and projected critical within 3 days
    const socTrend = computeSocTrend(siteId);
    if (socTrend && socTrend.declining && socTrend.daysUntilCritical !== null && socTrend.daysUntilCritical <= 3) {
        const when = socTrend.daysUntilCritical < 1 ? 'today' : `in about ${socTrend.daysUntilCritical} day${socTrend.daysUntilCritical === 1 ? '' : 's'}`;
        reasons.push(`Battery draining ${Math.abs(socTrend.slopePerDay).toFixed(1)}% a day, critical ${when}`);
    }

    // (a trailer that needs attention for another reason still says it is cold)
    if (reasons.length > 0) return { status: 'attention', reason: [...reasons, cold?.level === 'watch' ? cold.text : null].filter(Boolean).join('; ') };

    // --- WATCH triggers ---
    const watchReasons = [];

    if (cold?.level === 'watch') watchReasons.push(cold.text);

    // Low SOC (20-40%)
    if (soc !== null && soc >= 20 && soc < 40) {
        watchReasons.push(`Battery low: ${soc.toFixed(0)}%`);
    }

    if (snapshot.battery_temp != null && snapshot.battery_temp >= 40) {
        watchReasons.push(`Battery warm: ${fmtTempF(snapshot.battery_temp)}`);
    }

    if (lostBattery) watchReasons.push(`Battery monitor stopped reporting to the Cerbo ${formatAge(lostBattery.hours_behind * 3600000)} ago; voltage is read from the solar charger`);
    const voltageIssue = voltageIssueText(snapshot.voltage_check);
    if (voltageIssue) watchReasons.push(voltageIssue);
    watchReasons.push(...batteryFindings(snapshot.battery).watch);
    if (snapshot.battery?.bms_silent_since) watchReasons.push(`Battery BMS stopped reporting to the Cerbo ${formatAge(Date.now() - snapshot.battery.bms_silent_since)} ago; the percentage is the shunt's`);

    // SOC declining > 2%/day (but not yet critical-imminent)
    if (socTrend && socTrend.declining && socTrend.slopePerDay < -2) {
        watchReasons.push(`Battery draining ${Math.abs(socTrend.slopePerDay).toFixed(1)}% a day`);
    }

    // Energy deficit 2-4 days, or a longer streak on a still-full battery
    if ((deficitStreak >= 2 && deficitStreak < 5) || (deficitStreak >= 5 && !deficitUrgent)) {
        watchReasons.push(`Using more power than solar provides: ${deficitStreak} days running${deficitStreak >= 5 ? `, but the battery is holding at ${soc.toFixed(0)}%` : ''}`);
    }

    if (watchReasons.length > 0) return { status: 'watch', reason: watchReasons.join('; ') };

    return { status: 'good', reason: null };
}

// Fast SOC trend from in-memory dailyEnergy (no DB query)
export function computeSocTrend(siteId) {
    const siteEnergy = dailyEnergy.get(siteId);
    if (!siteEnergy) return null;

    // Compare like with like: where the battery stood at the end of each of the last five completed days
    // (midnight on the fleet's clock). Mixing a morning reading with a live one turns normal overnight
    // drain into a false "declining" trend. Three days are needed to call it a trend, and each is placed
    // on its real date: a trailer that reports only some days does not get its gaps squeezed out.
    const today = todayStr();
    const from = addDays(today, -5);
    const days = Object.entries(siteEnergy)
        .filter(([d, v]) => d < today && d >= from && v && v.battery_soc_eod != null)
        .sort(([a], [b]) => a.localeCompare(b));
    if (days.length < 3) return null;
    const pts = days.map(([d, v]) => ({ x: (Date.parse(d) - Date.parse(from)) / 86400000, y: Number(v.battery_soc_eod) }));

    // Least-squares slope (SOC % per day)
    const n = pts.length;
    const xMean = pts.reduce((s, p) => s + p.x, 0) / n;
    const yMean = pts.reduce((s, p) => s + p.y, 0) / n;
    let num = 0, den = 0;
    for (const p of pts) { num += (p.x - xMean) * (p.y - yMean); den += (p.x - xMean) ** 2; }
    const slopePerDay = den ? num / den : 0;

    // A battery that filled up is not draining, whatever its midnight readings did. The percentage is
    // worked out from voltage, and overnight a few hundredths of a volt move it by ten points.
    const filled = (d) => !!d && (d.reached_float === true || (d.battery_soc_peak != null && d.battery_soc_peak >= 95));
    const refilled = filled(siteEnergy[today]) || filled(days[n - 1][1]);

    const currentSoc = snapshotCache.get(siteId)?.battery_soc ?? pts[n - 1].y;
    const declining = slopePerDay < -3 && !refilled;  // >3 %/day sustained, not noise

    let daysUntilCritical = null;
    if (declining && currentSoc > 20) {
        daysUntilCritical = Math.round((currentSoc - 20) / Math.abs(slopePerDay));
    }

    return { slopePerDay, declining, daysUntilCritical };
}
