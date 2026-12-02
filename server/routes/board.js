import { buildTrailerBoard, buildSiteBoard, summarize } from '../services/board.js';
import { getRoster } from '../services/roster.js';
import { getTicketRefs } from '../db.js';
import { openRequestFor } from '../services/autoRequests.js';
import { cerbosOnOtherRouters } from '../services/routerClients.js';
import { routerClients, vrmMeta } from '../state.js';

export function registerBoardRoutes(app) {

// One complete row per trailer (health, telemetry, location, customer, rental)
app.get('/api/board/trailers', async (req, res) => {
    try {
        const [board, open] = await Promise.all([buildTrailerBoard(), getTicketRefs({ openOnly: true }).catch(() => [])]);
        // request: the open help desk request about this trailer, if there is one
        const rows = open.length ? board.map(r => ({ ...r, request: openRequestFor(r, open) })) : board;
        // issues: places where the records disagree and the roster had to guess
        // warming: the server restarted and hasn't finished its first read of VRM and InControl
        // A Cerbo whose clock is hours from where its trailer stands: a setting to put right, not a fault
        const clocks = rows.filter(r => r.in_service && r.cerbo?.clock).map(r => ({
            type: 'cerbo_clock', unit: r.unit, site_id: r.site_id, minor: true, detail: r.cerbo.clock.detail,
            fix: 'Set the time zone on the Cerbo (Settings, Date & Time). VRM follows the Cerbo, and its daily charts for this trailer use that clock.',
        }));
        // A Cerbo recorded on one trailer and seen plugged into another's router: the wrong trailer's power figures
        const elsewhere = cerbosOnOtherRouters(
            getRoster().units.map(u => ({ unit: u.unit, site_id: u.site_id, router_id: u.router?.id ?? null })),
            (id) => vrmMeta.get(id)?.identifier, routerClients,
        ).map(x => ({
            type: 'cerbo_elsewhere', unit: x.unit, site_id: x.site_id,
            detail: `The Cerbo recorded on "${x.unit}" is plugged into ${x.on_unit ? `the router of "${x.on_unit}"` : 'another trailer\'s router'}. The battery and solar shown for "${x.unit}" belong to that trailer.`,
            fix: 'On the Trailers page, give each of the two trailers its own Telemetry (the Cerbo goes with the router it is plugged into), or correct the names in VRM and InControl.',
        }));
        // A shunt beside the BMS that nobody has synchronised: it counts down from 100% whatever the battery holds
        const shunts = rows.filter(r => r.battery?.shunt_out_of_step).map(r => ({
            type: 'shunt_unsynced', unit: r.unit, site_id: r.site_id, minor: true,
            detail: `The shunt (BMV) on "${r.unit}" reads ${Math.round(r.battery.shunt_out_of_step.shunt)}% while the battery's BMS reads ${Math.round(r.battery.shunt_out_of_step.bms)}%. OMNI shows the BMS figure.`,
            fix: 'Set the battery capacity on the BMV (628 Ah) and synchronise it at full charge, or to the BMS figure, in VictronConnect or the remote console.',
        }));
        res.json({ success: true, trailers: rows, summary: summarize(rows), issues: [...getRoster().issues, ...elsewhere, ...shunts, ...clocks], warming: getRoster().warming });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Per-site rollup for the sites list
app.get('/api/board/sites', async (req, res) => {
    try {
        res.json({ success: true, sites: await buildSiteBoard() });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

}
