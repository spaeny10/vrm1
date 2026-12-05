// ============================================================
// What battery a trailer carries, and whose percentage to show.
//
// Two builds are in the field.
//   standard  One "battery monitor" in VRM: the battery's own CAN-bus
//             BMS. Its percentage has not been dependable on these
//             (it drifts), so OMNI works its own out from voltage.
//   new       Trailers 5011 on (Cerbo GX MK2): a 628 Ah bank whose BMS
//             reports its modules, and a BMV-712 shunt beside it.
//             Checked against VRM on Trailer 5016 over eight days, the
//             BMS percentage followed the energy going in and out
//             exactly, and agreed with the shunt, while the voltage
//             estimate ran 12 to 22 points high. On this build the
//             percentage is the measured one.
// The build is read from what the Cerbo reports, not from the unit
// number, so a trailer built with the same parts is recognised without
// anyone telling OMNI. Pure: no I/O.
// ============================================================

const num = (r) => { const v = Number(r?.rawValue); return r && r.rawValue !== '' && r.rawValue != null && Number.isFinite(v) ? v : null; };
const BMS_ONLY = new Set(['mcc', 'mdc', 'mvc', 'mdv', 'mcV', 'McV', 'SOH', 'mon', 'mof', 'Bm']);          // only a BMS sends these
const SHUNT_ONLY = new Set(['H1', 'H2', 'H4', 'H6', 'H21', 'H22']);                                       // a shunt's own history
export const SHUNT_OUT_OF_STEP = 15;       // points between the shunt and the BMS before it is called unsynchronised

// Alarm flags a battery or charger raises itself (0 none, 1 warning, 2 alarm). The BMS's low-charge flag is
// left out: on the standard build it rests on a percentage OMNI does not rely on.
const ALARM_CODES = new Set(['AL', 'AH', 'ALT', 'AHT', 'ACI', 'AHC', 'AHD', 'AHCT', 'ALCT', 'AIE', 'AHCV', 'AM']);

const COLD_CHARGE_CODE = 'ALCT';

// records: a Cerbo's current readings (after liveRecords / readableRecords)
// listed:  everything VRM lists for it, stale or not. Which build it is shows there even when the BMS has
//          stopped talking to the Cerbo (Trailer 5015's had been silent fifteen days).
export function readBattery(records = [], listed = records) {
    const byInstance = new Map();
    for (const r of records) {
        if (r.Device !== 'Battery Monitor') continue;
        if (!byInstance.has(r.instance)) byInstance.set(r.instance, []);
        byInstance.get(r.instance).push(r);
    }
    const get = (list, code) => num(list?.find(r => r.code === code));
    let bmsRecs = null, shuntRecs = null, bmsInstance = null, shuntInstance = null;
    for (const [instance, list] of byInstance) {
        if (list.some(r => BMS_ONLY.has(r.code))) { if (!bmsRecs) { bmsRecs = list; bmsInstance = instance; } }
        else if (list.some(r => SHUNT_ONLY.has(r.code))) { if (!shuntRecs) { shuntRecs = list; shuntInstance = instance; } }
    }
    const bms = bmsRecs ? {
        instance: bmsInstance, soc: get(bmsRecs, 'SOC'), soh: get(bmsRecs, 'SOH'),
        modules_online: get(bmsRecs, 'mon'), modules_offline: get(bmsRecs, 'mof'),
        min_cell_v: get(bmsRecs, 'mcV'), max_cell_v: get(bmsRecs, 'McV'),
        remaining_ah: get(bmsRecs, 'ca'), temp_c: get(bmsRecs, 'BT'),
        // the most the BMS will let the chargers put in right now (0: it has stopped charging)
        charge_limit_a: get(bmsRecs, 'mcc'),
        manufacturer: bmsRecs.find(r => r.code === 'Bm')?.rawValue || null,
    } : null;
    const shunt = shuntRecs ? { instance: shuntInstance, soc: get(shuntRecs, 'SOC'), capacity_ah: get(shuntRecs, 'ca'), consumed_ah: get(shuntRecs, 'CE') } : null;
    // The new build's BMS says how many of its modules are online; the standard one never does
    // null when VRM lists no BMS at all: then nothing is known from here
    const listedBms = listed.filter(r => r.Device === 'Battery Monitor' && BMS_ONLY.has(r.code));
    const build = listedBms.some(r => r.code === 'mon') ? 'new' : listedBms.length ? 'standard' : null;
    // The BMS is listed but no longer current, while something else (the shunt) still measures the battery
    const bmsSilentSince = !bms && listedBms.length && records.some(r => r.Device === 'Battery Monitor' && r.code === 'V')
        ? Math.max(0, ...listedBms.map(r => Number(r.timestamp) || 0)) * 1000 || null : null;
    // The Cerbo's own battery figure (its "active battery service"): what VRM shows
    const system = num(records.find(r => r.code === 'bs' && r.Device !== 'Gateway'));
    const measured = build === 'new' ? (system ?? bms?.soc ?? null) : null;
    const apart = shunt?.soc != null && bms?.soc != null ? Math.abs(shunt.soc - bms.soc) : null;

    const raised = records.filter(r => r.Device !== 'Gateway' && ALARM_CODES.has(r.code) && num(r) === 2);
    const nameOf = (r) => String(r.description || r.code).replace(/\s*alarm$/i, '').trim();
    const alarms = raised.map(nameOf);
    const err = records.find(r => r.code === 'ScERR');
    return {
        build, bms, shunt, system_soc: system, bms_silent_since: bmsSilentSince,
        measured_soc: measured != null ? Math.round(measured * 10) / 10 : null,
        // a shunt nobody has set up counts down from 100% whatever the battery holds
        shunt_out_of_step: build === 'new' && apart != null && apart >= SHUNT_OUT_OF_STEP ? { shunt: shunt.soc, bms: bms.soc } : null,
        alarms: [...new Set(alarms)],
        // The low charge temperature alarm is the weather, not a fault: a lithium battery near freezing is
        // not charged hard, and the alarm clears as it warms. It is kept apart from the other alarms so a
        // cold morning does not read as a trailer in trouble (services/intelligence.js decides what it means).
        cold_charge: raised.some(r => r.code === COLD_CHARGE_CODE),
        other_alarms: [...new Set(raised.filter(r => r.code !== COLD_CHARGE_CODE).map(nameOf))],
        charger_error: err && num(err) ? String(err.formattedValue || `code ${err.rawValue}`) : null,
    };
}

// What the trailer's status says about the battery itself (beyond how full it is)
//   b: readBattery().  Returns { attention: [], watch: [] }
export const CELLS_APART_V = 0.2;
export function batteryFindings(b) {
    const out = { attention: [], watch: [] };
    if (!b?.bms) return out;
    const { modules_online: on, modules_offline: off, min_cell_v: lo, max_cell_v: hi, soh } = b.bms;
    if (off != null && off > 0) out.attention.push(`${off} of ${(on || 0) + off} battery modules offline`);
    if (lo != null && hi != null && hi - lo >= CELLS_APART_V) out.watch.push(`Battery cells ${(hi - lo).toFixed(2)} V apart (${lo.toFixed(2)} to ${hi.toFixed(2)} V)`);
    if (soh != null && soh > 0 && soh < 80) out.watch.push(`Battery health ${Math.round(soh)}%`);
    return out;
}

// A battery whose BMS has raised its low charge temperature alarm, in words, or null when it has not.
//   b: readBattery(); soc: the percentage shown; temp: the battery temperature as text ("39°F"), if known
// On its own it is something to watch. It needs attention once the battery is also low, because a cold
// battery that is running down may not be able to charge back up.
export const COLD_AND_LOW_SOC = 40;
export function coldChargeFinding(b, soc, temp = null) {
    if (!b?.cold_charge) return null;
    const stopped = b.bms?.charge_limit_a === 0;
    const low = soc != null && soc < COLD_AND_LOW_SOC;
    const what = `Battery cold${temp ? ` (${temp})` : ''}${low ? ` and at ${Math.round(soc)}%` : ''}: BMS low charge temperature alarm${stopped ? ', charging stopped until it warms' : ''}`;
    return { level: low ? 'attention' : 'watch', text: what };
}

// When the Cerbo last started, from its uptime (ms), or null
export function cerboStartedAt(records = []) {
    const r = records.find(x => x.Device === 'Gateway' && x.code === 'mu');
    const up = num(r);
    return up != null && r.timestamp ? (Number(r.timestamp) - up) * 1000 : null;
}

// VRM's hourly figures as [[hour number, percent]], dropping anything that is not a percentage
export function hourlySoc(points = []) {
    const out = new Map();
    for (const p of points) {
        const t = Number(p?.[0]), v = Number(p?.[1]);
        // an hour VRM has no figure for comes as null, which is not 0%
        if (p?.[1] == null || p[1] === '' || !Number.isFinite(t) || !Number.isFinite(v) || v < 0 || v > 100) continue;
        out.set(Math.floor(t / 3600000), Math.round(v * 10) / 10);
    }
    return [...out].sort((a, b) => a[0] - b[0]);
}
