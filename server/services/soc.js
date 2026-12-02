// ============================================================
// Battery state of charge, from voltage.
//
// The percentage the trailers' BMS reports is not reliable (it drifts
// and never corrects itself), so OMNI works out its own from the pack
// voltage, using the usual LiFePO4 resting curve.
//
// Voltage only tells the truth about a battery that is resting or
// lightly loaded. While the sun is charging it the voltage sits well
// above the curve, and right after dusk it is still settling. So the
// figure is not allowed to move faster than the charge going in or the
// load coming out could move it, with two exceptions that are taken at
// once: the charger reporting float (full), and a low reading.
// Pure: no I/O.
// ============================================================

// Volts per cell at rest -> percent. The usual LiFePO4 chart; empty is where this pack's
// BMS cuts off (22.4 V for the 8-cell 25.6 V pack) rather than the chart's 2.5 V a cell.
const CURVE = [
    [3.40, 100], [3.35, 90], [3.32, 80], [3.30, 70], [3.27, 60], [3.26, 50],
    [3.25, 40], [3.22, 30], [3.20, 20], [3.00, 10], [2.80, 0],
];
export const SOC_CELLS = 8;

// What a resting pack at this voltage holds, in percent (one decimal). null when the reading is no voltage at all.
export function socFromVoltage(volts, cells = SOC_CELLS) {
    const pack = Number(volts);
    if (volts == null || !Number.isFinite(pack) || pack < cells * 1.5 || pack > cells * 4.5) return null;
    const v = pack / cells;
    if (v >= CURVE[0][0]) return 100;
    if (v <= CURVE[CURVE.length - 1][0]) return 0;
    for (let i = 0; i < CURVE.length - 1; i++) {
        const [hiV, hiP] = CURVE[i], [loV, loP] = CURVE[i + 1];
        if (v >= loV) return Math.round((loP + ((v - loV) / (hiV - loV)) * (hiP - loP)) * 10) / 10;
    }
    return 0;
}

// The curve as a SQL expression over a pack-voltage column (NULL when the reading is no voltage)
export function socSql(col, cells = SOC_CELLS) {
    const v = `(${col} / ${cells}.0)`;
    const parts = [`WHEN ${col} IS NULL OR ${col} < ${cells * 1.5} OR ${col} > ${cells * 4.5} THEN NULL`, `WHEN ${v} >= ${CURVE[0][0]} THEN 100`, `WHEN ${v} <= ${CURVE[CURVE.length - 1][0]} THEN 0`];
    for (let i = 0; i < CURVE.length - 1; i++) {
        const [hiV, hiP] = CURVE[i], [loV, loP] = CURVE[i + 1];
        parts.push(`WHEN ${v} >= ${loV} THEN ${loP} + (${v} - ${loV}) / ${(hiV - loV).toFixed(4)} * ${hiP - loP}`);
    }
    return `(CASE ${parts.join(' ')} END)`;
}
// A stored reading's percentage: as recorded where it was OMNI's own ('voltage') or the measured figure of
// the newer build ('measured'); the curve where only an old BMS figure was kept
export const storedSocSql = (alias = '') => {
    const p = alias ? `${alias}.` : '';
    return `(CASE WHEN ${p}raw_battery->>'soc_from' IN ('voltage', 'measured') THEN ${p}battery_soc ELSE COALESCE(${socSql(`${p}battery_voltage`)}, ${p}battery_soc) END)`;
};
// The same for a row already read into memory
export function withOwnSoc(row) {
    const from = row?.raw_battery?.soc_from ?? row?.soc_from;
    if (!row || from === 'voltage' || from === 'measured') return row;
    const own = socFromVoltage(row.battery_voltage);
    return own == null ? row : { ...row, battery_soc: own, battery_soc_reported: row.battery_soc };
}

const FLOAT = 5;                    // Victron charge state: float, the charger considers the battery full
const HOUR = 3600 * 1000;
const round = (v) => Math.round(Math.min(100, Math.max(0, v)) * 100) / 100;

// The percentage to show for one reading.
//   reading: { voltage (V), powerW (battery power, + = charging), chargeState (Victron code) }
//   prev:    { soc, at } OMNI's own figure from the reading before (null at start-up)
//   capacityWh: the battery bank, for how far a given charge or load can move it
export function estimateSoc(reading, prev, now, capacityWh) {
    const target = socFromVoltage(reading?.voltage);
    if (target == null) return null;
    // Float means full, as long as the voltage is where a full battery could be (a stale or odd charge state is not proof)
    if (Number(reading.chargeState) === FLOAT && target >= 70) return 100;
    const age = prev ? now - prev.at : null;
    if (!prev || prev.soc == null || !(age > 0) || age > 6 * HOUR || !(capacityWh > 0)) return round(target);

    const hours = age / HOUR;
    const p = Number(reading.powerW);
    const power = Number.isFinite(p) ? p : 0;
    // A low battery is never smoothed away: when it reads low and is not being charged, that is the figure
    if (target <= 30 && target < prev.soc && power <= 0) return round(target);

    // How far the energy that moved could have taken it, with room for the curve to pull the figure
    // back to what the voltage says (half as much again, plus a little an hour either way)
    const moved = (watts) => (watts * hours / capacityWh) * 100;
    const up = moved(Math.max(power, 0)) * 1.5 + 1 * hours;
    const down = moved(Math.max(-power, 0)) * 1.5 + 2 * hours;
    return round(Math.min(prev.soc + up, Math.max(prev.soc - down, target)));
}
