// Automatic requests for trailers that go offline: when one is opened, reopened or closed.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

// The rules are pure; the modules around them reach for the database and the roster
mock.module('../db.js', { namedExports: { getTicketRefs: async () => [], insertTicket: async () => null, updateTicket: async () => null, insertTicketMessage: async () => null, getHelpDeskStaff: async () => [], insertNotification: async () => null, insertAuditLog: async () => null } });
mock.module('./board.js', { namedExports: { buildTrailerBoard: async () => [] } });
mock.module('./roster.js', { namedExports: { getRoster: () => ({ warming: false }), telemetryReady: () => true } });
const { planOfflineRequests, openRequestFor, ticketsForRow, outageKey, offlineSubject, OFFLINE_KEY } = await import('./autoRequests.js');

const HOUR = 3600 * 1000;
const NOW = 1_800_000_000_000;
const row = (unit, over = {}) => ({ key: `v${unit}`, unit: `Trailer ${unit}`, trailer_id: unit, site_id: 300000 + unit, site_ids: [300000 + unit], health: 'offline', in_service: true, last_seen: NOW - 3 * HOUR, diagnosis: 'No data from trailer — router and Cerbo silent', ...over });
const ticket = (over = {}) => ({ id: 9, status: 'new', source: 'staff', external_source: null, external_id: null, trailer_id: null, site_id: null, trailer_unit: null, assignee_id: null, human_messages: 0, marks: [], created_at: NOW - 100 * HOUR, resolved_at: null, updated_at: NOW - 100 * HOUR, ...over });
const plan = (rows, tickets = [], over = {}) => planOfflineRequests({ rows, tickets, now: NOW, ...over });
const auto = (r, over = {}) => ticket({ source: 'auto', external_source: OFFLINE_KEY, external_id: outageKey(r), trailer_id: r.trailer_id, site_id: r.site_id, trailer_unit: r.unit, created_at: r.last_seen + HOUR, ...over });

test('a trailer in service that has been offline a few hours gets a request', () => {
    const p = plan([row(564)]);
    assert.deepEqual(p.open.map(o => [o.row.unit, o.key]), [['Trailer 564', `564:${NOW - 3 * HOUR}`]]);
    assert.equal(offlineSubject(row(564)), 'Trailer 564 offline: no data from trailer, router and Cerbo silent');
});

test('a short drop-out is not an outage yet', () => {
    assert.equal(plan([row(564, { last_seen: NOW - 10 * 60 * 1000 })]).open.length, 0);
});

test('a trailer that was already offline long ago is left for a person', () => {
    assert.equal(plan([row(501, { last_seen: NOW - 300 * 24 * HOUR })]).open.length, 0);
});

test('yard and shop units, healthy units and units that never reported get nothing', () => {
    const p = plan([row(1, { in_service: false }), row(2, { health: 'attention' }), row(3, { health: 'good' }), row(4, { last_seen: null })]);
    assert.equal(p.open.length, 0);
});

test('nothing is opened right after a restart, before telemetry is back', () => {
    assert.equal(plan([row(564)], [], { ready: false }).open.length, 0);
});

test('an open request for the trailer, from anyone, means no second one', () => {
    const r = row(564);
    assert.equal(plan([r], [ticket({ trailer_unit: 'trailer 564', source: 'odoo', status: 'open' })]).open.length, 0);     // the Odoo bot's
    assert.equal(plan([r], [ticket({ site_id: r.site_id, status: 'waiting' })]).open.length, 0);                          // a tech's
    assert.equal(plan([r], [ticket({ trailer_id: 999, status: 'open' })]).open.length, 1);                                // another trailer's
});

test('the same outage never gets a second request, even after a person resolves the first', () => {
    const r = row(564);
    const closed = auto(r, { status: 'resolved', resolved_at: NOW - HOUR, human_messages: 1 });
    const p = plan([r], [closed]);
    assert.equal(p.open.length, 0);
    assert.equal(p.reopen.length, 0);
});

test('a request a person opened and closed during this outage also covers it', () => {
    const r = row(564);
    const byHand = ticket({ trailer_id: 564, status: 'resolved', created_at: r.last_seen + 30 * 60 * 1000, resolved_at: r.last_seen + HOUR });
    assert.equal(plan([r], [byHand]).open.length, 0);
    const older = ticket({ trailer_id: 564, status: 'resolved', created_at: r.last_seen - 50 * HOUR, resolved_at: r.last_seen - 40 * HOUR });
    assert.equal(plan([r], [older]).open.length, 1);            // an old, unrelated request does not
});

test('coming back resolves a request nobody touched', () => {
    const was = row(564);
    const back = row(564, { health: 'good', last_seen: NOW });
    const p = plan([back], [auto(was)]);
    assert.deepEqual(p.recover.map(x => [x.ticket.id, x.resolve]), [[9, true]]);
    assert.equal(p.open.length, 0);
});

test('coming back only notes it when someone is working the request', () => {
    const was = row(564);
    const back = row(564, { health: 'attention', last_seen: NOW });
    assert.equal(plan([back], [auto(was, { assignee_id: 7, status: 'open' })]).recover[0].resolve, false);
    assert.equal(plan([back], [auto(was, { human_messages: 2 })]).recover[0].resolve, false);
});

test('the back-online note is written once', () => {
    const was = row(564);
    const back = row(564, { health: 'good', last_seen: NOW });
    const t = auto(was, { assignee_id: 7, status: 'open' });
    assert.equal(plan([back], [{ ...t, marks: [`back:${t.external_id}`] }]).recover.length, 0);
});

test('a trailer still offline leaves its request alone', () => {
    const r = row(564);
    const p = plan([r], [auto(r)]);
    assert.deepEqual([p.open.length, p.reopen.length, p.recover.length], [0, 0, 0]);
});

test('dropping again within a day reopens the same request; later than that opens a new one', () => {
    const first = row(564, { last_seen: NOW - 20 * HOUR });
    const again = row(564, { last_seen: NOW - 2 * HOUR });
    const closedRecently = auto(first, { status: 'resolved', resolved_at: NOW - 10 * HOUR });
    const p = plan([again], [closedRecently]);
    assert.deepEqual([p.open.length, p.reopen.length], [0, 1]);
    assert.equal(p.reopen[0].key, outageKey(again));
    const closedDaysAgo = auto(first, { status: 'resolved', resolved_at: NOW - 60 * HOUR, created_at: NOW - 70 * HOUR });
    const q = plan([again], [closedDaysAgo]);
    assert.deepEqual([q.open.length, q.reopen.length], [1, 0]);
});

test('requests made by people are never auto-resolved', () => {
    const back = row(564, { health: 'good', last_seen: NOW });
    assert.equal(plan([back], [ticket({ trailer_id: 564, source: 'staff' }), ticket({ id: 10, trailer_id: 564, source: 'odoo', external_source: 'odoo', external_id: '20450' })]).recover.length, 0);
});

test('the request shown beside a trailer is the open one, a waiting customer first', () => {
    const r = row(564);
    const tickets = [
        ticket({ id: 1, trailer_id: 564, status: 'resolved' }),
        ticket({ id: 2, trailer_id: 564, status: 'open', assignee_name: 'Aaron Stewart', updated_at: NOW - HOUR }),
        ticket({ id: 3, trailer_unit: 'TRAILER 564', status: 'new', awaiting_reply: true, updated_at: NOW - 5 * HOUR }),
        ticket({ id: 4, trailer_id: 111, status: 'open' }),
    ];
    assert.deepEqual(openRequestFor(r, tickets), { id: 3, status: 'new', assignee_name: null, automatic: false, count: 2 });
    assert.equal(openRequestFor(row(777), tickets), null);
    assert.equal(ticketsForRow(r, tickets).length, 3);
});
