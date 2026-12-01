// ============================================================
// Solar that was read from a dead charger.
//
// When a solar charger is replaced, VRM keeps listing the old one, and
// lists it first. OMNI used to read the first one it found, so such a
// trailer showed no sun at all from the day of the swap. The reading is
// right from now on (services/diag.js); this blanks what was stored in
// the meantime, once per trailer, so those days read as "not known"
// rather than as "no solar".
// ============================================================
import { clearMisreadSolar, getSetting, setSetting } from '../db.js';
import { dailyEnergy, yieldTracker, dbAvailable } from '../state.js';
import { dayOf } from '../lib/days.js';

const SETTING = 'solar_misread_repaired';
const repaired = new Set();
let loaded = false;

// misread: { device, instance, since (ms) } from misreadSolar()
export async function forgetMisreadSolar(siteId, siteName, misread) {
    if (!dbAvailable || !misread?.since) return false;
    try {
        if (!loaded) {
            loaded = true;
            for (const id of JSON.parse(await getSetting(SETTING, '[]'))) repaired.add(Number(id));
        }
        if (repaired.has(siteId)) return false;
        repaired.add(siteId);
        const blanked = await clearMisreadSolar(siteId, misread.since, Date.now());
        await setSetting(SETTING, JSON.stringify([...repaired]));

        // The same in memory: those days are not known, and today's count starts from the live charger
        const from = dayOf(misread.since);
        const days = dailyEnergy.get(siteId) || {};
        for (const date of Object.keys(days)) if (date > from) days[date].yield_wh = null;
        yieldTracker.delete(siteId);
        console.log(`  ${siteName}: solar was being read from ${misread.device} #${misread.instance}, which stopped sending on ${from}. ${blanked} stored readings blanked.`);
        return true;
    } catch (err) {
        repaired.delete(siteId);
        console.error(`  ${siteName}: could not blank misread solar: ${err.message}`);
        return false;
    }
}
