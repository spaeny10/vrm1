// ============================================================
// Does the battery monitor agree with the solar charger?
//
// Both measure the same battery. Across the fleet they agree to within
// what the cable between them loses while charging (about 0.02 V per
// amp, half a volt in full sun), and the Cerbo's own "system" voltage
// is simply the monitor's. A battery monitor whose link to the Cerbo
// has failed goes on being listed with the last figures it sent:
// Trailer 575's read 27.8 V and 99% for days while the charger measured
// 26.6 V on the same battery, and the Cerbo itself had stopped using it.
//
// Three outcomes:
//   monitor_out   the Cerbo's own voltage sides with the charger against
//                 the monitor. The monitor is not read at all.
//   monitor_high  the monitor reads above the charger at the same moment,
//                 which a cable cannot do. One of them is wrong.
//   charger_high  the charger reads above the monitor by more than the
//                 cable loses. A bad connection, or one of them is wrong.
// The last two are only reported once seen on two readings running.
// Pure: no I/O.
// ============================================================

export const MONITOR_HIGH_V = 0.5;   // monitor above the charger. Fleet: never more than 0.02 V
export const CHARGER_HIGH_V = 0.7;   // charger above the monitor, after the cable's share. Fleet: never more than 0.12 V
export const CABLE_V_PER_A = 0.02;   // what the cable loses per amp of charge
const SIDES_WITH_V = 0.3;            // the Cerbo's voltage "agrees" with the charger within this
const SAME_MOMENT_S = 300;           // two readings this close in time were taken together

const num = (r) => { const v = Number(r?.rawValue); return r && r.rawValue !== '' && r.rawValue != null && Number.isFinite(v) ? v : null; };
const round2 = (v) => Math.round(v * 100) / 100;

// records: the Cerbo's current readings (liveRecords). currentA: battery current, + charging.
// Returns null when there is nothing to compare, else
// { issue: null | 'monitor_out' | 'monitor_high' | 'charger_high', monitor_v, charger_v, system_v }
export function checkBatteryVoltage(records = [], currentA = null) {
    const monRec = records.find(r => r.code === 'V' && r.Device !== 'Gateway');
    const mon = num(monRec);
    if (mon == null) return null;
    const chargers = records.filter(r => r.code === 'ScV' && num(r) != null);
    if (!chargers.length) return null;
    // Where the Cerbo runs the charger (DVCC, charge state "external control") it hands the charger the
    // battery voltage to work to, and the charger reports that figure back. The charger is then no witness
    // of its own: it and the Cerbo's system voltage are both the BMS's number, and a shunt that disagrees
    // with them may be the only one measuring. Nothing is judged on such a system.
    const dvcc = num(records.find(r => r.Device === 'Gateway' && r.code === 'bol')) === 1;
    if (dvcc || records.some(r => r.code === 'ScS' && num(r) === 252)) return null;
    // with more than one charger, the one that agrees best: only a monitor at odds with all of them is at odds
    const chgRec = chargers.reduce((best, r) => Math.abs(num(r) - mon) < Math.abs(num(best) - mon) ? r : best);
    const chg = num(chgRec);
    const sys = num(records.find(r => r.code === 'bv'));
    const out = { issue: null, monitor_v: round2(mon), charger_v: round2(chg), system_v: sys == null ? null : round2(sys) };

    const apart = Math.abs(mon - chg);
    if (sys != null && apart > MONITOR_HIGH_V && Math.abs(mon - sys) > MONITOR_HIGH_V && Math.abs(sys - chg) <= SIDES_WITH_V) {
        return { ...out, issue: 'monitor_out' };
    }
    const together = monRec.timestamp && chgRec.timestamp && Math.abs(Number(monRec.timestamp) - Number(chgRec.timestamp)) <= SAME_MOMENT_S;
    if (!together) return out;
    if (mon - chg > MONITOR_HIGH_V) return { ...out, issue: 'monitor_high' };
    const cable = CABLE_V_PER_A * Math.max(Number(currentA) || 0, 0);
    if (chg - mon - cable > CHARGER_HIGH_V) return { ...out, issue: 'charger_high' };
    return out;
}

// The readings without the battery monitor's, and without what the Cerbo works out from it (battery
// current, percentage, state). What is left is what the charger and the Cerbo measure themselves.
const FROM_MONITOR = new Set(['bc', 'bs', 'bst', 'bp']);
export function withoutMonitor(records = []) {
    const mon = records.find(r => r.code === 'V' && r.Device !== 'Gateway');
    if (!mon) return records;
    return records.filter(r => !(r.Device === mon.Device && r.instance === mon.instance)
        && !(r.Device === 'System overview' && FROM_MONITOR.has(r.code)));
}

// A Cerbo's current readings as OMNI reads them: a battery monitor the Cerbo has stopped using is left out.
// Returns { records, check } (check as checkBatteryVoltage gives it, or null).
export function readableRecords(records = []) {
    const amps = num(records.find(r => r.code === 'I' && r.Device !== 'Gateway')) ?? num(records.find(r => r.code === 'bc'));
    const check = checkBatteryVoltage(records, amps);
    return { records: check?.issue === 'monitor_out' ? withoutMonitor(records) : records, check };
}

// What goes on the snapshot. A monitor the Cerbo has dropped is acted on at once; the other two wait
// for a second reading running (`before` is the check from the reading before).
export function confirmVoltageCheck(check, before = null) {
    if (!check || !check.issue) return null;
    const confirmed = check.issue === 'monitor_out' || before?.issue === check.issue;
    return { ...check, confirmed };
}

// The sentence for a trailer's status, or null
export function voltageIssueText(vc) {
    if (!vc?.confirmed) return null;
    const v = (x) => `${Number(x).toFixed(1)} V`;
    if (vc.issue === 'monitor_out') return `Battery monitor reads ${v(vc.monitor_v)} but the Cerbo and the solar charger measure ${v(vc.system_v)}; the monitor is ignored, so battery current and power use are not known`;
    if (vc.issue === 'monitor_high') return `Battery monitor reads ${v(vc.monitor_v)} but the solar charger measures ${v(vc.charger_v)} on the same battery; one of them is wrong`;
    if (vc.issue === 'charger_high') return `Solar charger measures ${v(vc.charger_v)} but the battery monitor reads ${v(vc.monitor_v)}, more than the cable between them loses; check the battery connections`;
    return null;
}
