// ============================================================
// What VRM's installation list says about each Cerbo.
//
// One request returns, for every installation: when it last sent data,
// the timezone its clock is on, its firmware, and any alarm VRM has
// raised for it. That is not enough to replace the per-trailer read
// (no solar yield, charge stage or temperatures), but it says which
// trailers have nothing new to read, and it carries three things OMNI
// had no fleet-wide view of. Pure: no I/O.
// ============================================================

const HOUR = 3600 * 1000;

// One installation from GET /users/{id}/installations?extended=1, in OMNI's terms
export function readInstallation(site) {
    if (!site || site.idSite == null) return null;
    const attr = (code) => (site.extended || []).find(e => e.code === code)?.rawValue ?? null;
    const alarms = (site.current_alarms || []).filter(a => a && a.cleared == null).map(a => {
        const what = String(a.description || a.nameEnum || 'Alarm').trim();
        return {
            what, device: a.device || null,
            since: a.started ? Number(a.started) * 1000 : null,
            // An alarm on the BMS's own percentage rests on a figure OMNI does not rely on
            on_bms_percentage: /state of charge/i.test(what),
        };
    });
    return {
        site_id: site.idSite,
        name: site.name || null,
        // the Cerbo's own network address: how it can be recognised on a router's client list
        identifier: site.identifier ? String(site.identifier).toLowerCase() : null,
        last_data_at: site.last_timestamp ? Number(site.last_timestamp) * 1000 : null,
        timezone: site.timezone || null,
        utc_offset_hours: Number.isFinite(Number(site.timezone_offset)) && site.timezone_offset != null ? Number(site.timezone_offset) / 3600 : null,
        firmware: attr('v'),
        alarms,
    };
}

// Is there anything new to read from this Cerbo?
//   snap: what OMNI has from the last read ({ vrm_timestamp, timestamp } | undefined)
//   meta: readInstallation() for it, from the list just fetched (null when the list could not be read)
// A Cerbo that has sent nothing since the last read is skipped: VRM would only serve the same
// readings again. Everything is read at start-up, whenever the list is missing, and at least every
// six hours regardless, so a wrong "nothing new" can't last.
export function shouldRead(snap, meta, now = Date.now()) {
    if (!snap || !meta || meta.last_data_at == null) return true;
    if (!snap.timestamp || now - snap.timestamp > 6 * HOUR) return true;
    return meta.last_data_at > (snap.vrm_timestamp || 0);
}

// The hours from UTC a place is on, near enough, from where it is on the map (standard time)
export const offsetAtLongitude = (lon) => (lon == null || !Number.isFinite(Number(lon)) ? null : Math.round(Number(lon) / 15));

// A Cerbo whose clock is hours away from where the trailer stands. An hour or two is a trailer
// that moved to the next zone, or summer time; three or more is a clock nobody set.
export function clockProblem(meta, longitude) {
    const here = offsetAtLongitude(longitude);
    if (!meta || meta.utc_offset_hours == null || here == null) return null;
    const off = Math.abs(meta.utc_offset_hours - here);
    if (off < 3) return null;
    const zone = (h) => `UTC${h === 0 ? '' : `${h > 0 ? '+' : '−'}${Math.abs(h)}`}`;
    return { timezone: meta.timezone, hours_off: off, detail: `The Cerbo's clock is on ${meta.timezone || zone(meta.utc_offset_hours)} (${zone(meta.utc_offset_hours)}); the trailer is about ${zone(here)}.` };
}
