import { dbAvailable } from '../state.js';
import { computeDailyMetrics, getSetting, setSetting } from '../db.js';

// The daily battery figures for the last month, worked out again from voltage. Once, in the background.
export async function recountDailyBattery(days = 30) {
    if (!dbAvailable) return;
    try {
        if ((await getSetting('daily_battery_from_voltage', 'no')) === 'yes') return;
        let done = 0;
        for (let i = 1; i <= days; i++) {
            done += await computeDailyMetrics(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
        }
        await setSetting('daily_battery_from_voltage', 'yes');
        console.log(`  Daily battery figures recounted from voltage: ${done} trailer-days`);
    } catch (err) {
        console.error('  Daily battery recount failed:', err.message);
    }
}

// Lazy daily metrics computation — call after VRM poll
export let lastMetricsDate = null;

export async function computeYesterdayMetrics() {
    if (!dbAvailable) return;
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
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
