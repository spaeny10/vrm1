import { dbAvailable } from '../state.js';
import { computeDailyMetrics, getSetting, setSetting } from '../db.js';
import { daysAgo } from '../lib/days.js';

// The daily battery figures for the last month, worked out again: from voltage, and on the fleet's days
// (midnight to midnight there, not UTC). Once, in the background.
export async function recountDailyBattery(days = 30) {
    if (!dbAvailable) return;
    try {
        if ((await getSetting('daily_battery_local_days', 'no')) === 'yes') return;
        let done = 0;
        for (let i = 1; i <= days; i++) {
            done += await computeDailyMetrics(daysAgo(i));
        }
        await setSetting('daily_battery_local_days', 'yes');
        console.log(`  Daily battery figures recounted on the fleet's days: ${done} trailer-days`);
    } catch (err) {
        console.error('  Daily battery recount failed:', err.message);
    }
}

// Lazy daily metrics computation — call after VRM poll
export let lastMetricsDate = null;

export async function computeYesterdayMetrics() {
    if (!dbAvailable) return;
    const yesterday = daysAgo(1);
    if (lastMetricsDate === yesterday) return; // already computed today
    try {
        const count = await computeDailyMetrics(yesterday);
        if (count > 0) {
            lastMetricsDate = yesterday;
            console.log(`  ✓ Analytics: computed ${count} daily metrics for ${yesterday}`);
        }
    } catch (err) {
        console.error('  Analytics computation error:', err.message);
    }
}
