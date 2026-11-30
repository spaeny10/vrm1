// Importing Odoo help desk tickets: what each one becomes in OMNI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTicketImport, stripQuoted, messageText, parseEmailFrom, findUnitInText, findUnitsInText, stageToStatus, matchStaff } from './odooTickets.js';

const STAFF = [
    { id: 7, display_name: 'Aaron Stewart', email: 'astewart@bigview.ai' },
    { id: 8, display_name: 'Caleb Crump', email: null },
];
const ROWS = [
    { key: 'v1', unit: 'Trailer 519', trailer_id: 19, site_id: 300519, site: { id: 4, name: 'Midwest City' }, customer: { id: 2, name: 'Koch Security' } },
    { key: 'v2', unit: 'Trailer 5013', trailer_id: 13, site_id: 305013, site: { id: 9, name: 'Andover, Kansas' }, customer: null },
    { key: 'v3', unit: 'RK211-207', trailer_id: 27, site_id: -161, site: null, customer: null },
];
const CTX = {
    staff: STAFF, rows: ROWS, staffDomains: ['bigview.ai', 'jetstreamsys.com'], baseUrl: 'https://odoo.example/',
    users: new Map([[30, { name: 'Aaron Stewart', login: 'astewart@bigview.ai', email: 'astewart@bigview.ai' }], [31, { name: 'Aaron Hubbard', login: 'ahubbard@jetstreamsys.com', email: 'ahubbard@jetstreamsys.com' }]]),
};
const ticket = (over = {}) => ({
    id: 20443, name: 'Garrett - Park Meadows T(510,512,515,555,571)', team_id: [25, 'BIGView Technical Operations & Monitoring'],
    stage_id: [10, 'New - Pending Assigned'], user_id: [30, 'Aaron Stewart'], partner_id: [77, 'Becklar, Stephanie Robles'],
    partner_name: 'Stephanie Robles', partner_email: 'SRobles@becklar.com', partner_phone: false, priority: '0',
    description: '<p>We are unable to connect to the cameras on this site.</p>', create_date: '2026-11-27 23:54:23',
    create_uid: [1, 'OdooBot'], x_triage_incident_key: false, ...over,
});
const email = (id, date, from, body, over = {}) => ({ id, res_id: 20443, date, email_from: from, author_id: false, message_type: 'email', subtype_id: [1, 'Discussions'], is_internal: false, body, attachment_ids: [], ...over });
const THREAD = [
    email(1, '2026-11-27 23:54:18', '"Stephanie Robles" <srobles@becklar.com>', '<p>We are unable to connect to the cameras on this site.</p>', { subtype_id: [5, 'Ticket Created'] }),
    email(2, '2026-11-28 20:24:48', '"Aaron Stewart" <astewart@bigview.ai>', '<p>Hi Stephanie, is it only 512?</p><blockquote><p>We are unable to connect…</p></blockquote>'),
    email(3, '2026-11-29 17:09:41', '"Yoselin A. Terrazas" <yterrazas@becklar.com>', '<div>Only 515 and 510 are down.</div><div data-o-mail-quote="1">On Nov 28 Aaron wrote:</div><p data-o-mail-quote="1">Hi Stephanie, is it only 512?</p>'),
    { id: 4, res_id: 20443, date: '2026-11-27 23:54:23', email_from: '"OdooBot" <odoobot@example.com>', author_id: [2, 'OdooBot'], message_type: 'auto_comment', subtype_id: [2, 'Note'], is_internal: false, body: '<p>Dear Stephanie, your request has been received.</p>', attachment_ids: [] },
];

test('a customer ticket keeps its requester, its dates and each message as its own entry', () => {
    const p = planTicketImport(ticket(), THREAD, CTX);
    assert.equal(p.external_id, '20443');
    assert.equal(p.ticket.subject, 'Garrett - Park Meadows T(510,512,515,555,571)');
    assert.equal(p.ticket.requester_name, 'Stephanie Robles');
    assert.equal(p.ticket.requester_email, 'srobles@becklar.com');
    assert.equal(p.ticket.customer_visible, true);
    assert.equal(p.ticket.source, 'odoo');
    assert.equal(p.ticket.external_url, 'https://odoo.example/odoo/helpdesk/25/tickets/20443');
    assert.equal(p.ticket.created_at, Date.UTC(2026, 10, 27, 23, 54, 23));
    assert.equal(p.ticket.updated_at, Date.UTC(2026, 10, 29, 17, 9, 41));
    assert.deepEqual(p.messages.map(m => [m.external_id, m.author_name, m.author_role, m.internal]), [
        ['description', 'Stephanie Robles', 'customer', false],
        ['m2', 'Aaron Stewart', 'staff', false],
        ['m3', 'Yoselin A. Terrazas', 'customer', false],
    ]);
});

test('the email that opened the ticket and the automatic acknowledgement are not repeated', () => {
    const p = planTicketImport(ticket(), THREAD, CTX);
    assert.equal(p.messages.filter(m => /unable to connect/.test(m.body)).length, 1);
    assert.equal(p.messages.some(m => /has been received/.test(m.body)), false);
});

test('quoted earlier emails are dropped from each reply', () => {
    const p = planTicketImport(ticket(), THREAD, CTX);
    assert.equal(p.messages[1].body, 'Hi Stephanie, is it only 512?');
    assert.equal(p.messages[2].body, 'Only 515 and 510 are down.');
});

test('the owner is matched to an OMNI user and an owned ticket is in progress', () => {
    const p = planTicketImport(ticket(), THREAD, CTX);
    assert.equal(p.ticket.assignee_id, 7);
    assert.equal(p.ticket.status, 'open');
    assert.equal(p.messages[1].author_user_id, 7);
});

test('the customer is waiting when theirs was the last word', () => {
    assert.equal(planTicketImport(ticket(), THREAD, CTX).ticket.awaiting_reply, true);
    assert.equal(planTicketImport(ticket(), THREAD.slice(0, 2), CTX).ticket.awaiting_reply, false);
    assert.equal(planTicketImport(ticket(), THREAD, CTX).ticket.first_response_at, Date.UTC(2026, 10, 28, 20, 24, 48));
});

test('an owner with no OMNI login leaves the request unassigned and says who had it', () => {
    const p = planTicketImport(ticket({ user_id: [31, 'Aaron Hubbard'] }), [], CTX);
    assert.equal(p.ticket.assignee_id, null);
    assert.equal(p.ticket.status, 'new');
    const line = p.messages.find(m => m.external_id === 'assignee');
    assert.equal(line.author_role, 'system');
    assert.match(line.body, /Aaron Hubbard/);
});

test('an owner is matched by name when Odoo gives no email', () => {
    const p = planTicketImport(ticket({ user_id: [99, 'Caleb Crump'] }), [], CTX);
    assert.equal(p.ticket.assignee_id, 8);
});

test('a bot ticket is internal, finds its trailer from the incident key and has no customer', () => {
    const p = planTicketImport(ticket({
        id: 20501, name: '[BOT] Trailer 5013: Router unavailable', partner_id: false, partner_name: false, partner_email: false,
        user_id: false, description: '<p>ICMP ping unavailable since 10:53:24 Nov 24 (6+ days).</p>', x_triage_incident_key: 'trailer-5013', team_id: [14, 'BigView'],
    }), [], CTX);
    assert.equal(p.ticket.customer_visible, false);
    assert.equal(p.ticket.requester_name, null);
    assert.equal(p.ticket.created_by, 'Monitoring bot');
    assert.equal(p.ticket.trailer_unit, 'Trailer 5013');
    assert.equal(p.ticket.trailer_id, 13);
    assert.equal(p.ticket.job_site_id, 9);
    assert.equal(p.ticket.awaiting_reply, false);
    assert.deepEqual(p.messages.map(m => [m.author_name, m.internal]), [['Monitoring bot', true]]);
});

test('an internal work ticket (no customer) stays internal and names who opened it', () => {
    const p = planTicketImport(ticket({
        name: 'Replace both PTZs on Trailer 519', partner_id: false, partner_name: false, partner_email: false, create_uid: [30, 'Aaron Stewart'], description: '<p>Both PTZs failed.</p>',
    }), [], CTX);
    assert.equal(p.ticket.customer_visible, false);
    assert.equal(p.ticket.created_by, 'Aaron Stewart');
    assert.equal(p.ticket.trailer_unit, 'Trailer 519');
    assert.equal(p.ticket.company_id, 2);
    assert.equal(p.messages[0].internal, true);
});

test('a ticket raised by one of our own people is not treated as a customer request', () => {
    const p = planTicketImport(ticket({ partner_name: 'Aaron Stewart', partner_email: 'astewart@bigview.ai' }), [], CTX);
    assert.equal(p.ticket.customer_visible, false);
    assert.equal(p.ticket.requester_email, null);
});

test('a sender Odoo stored as a raw email header is shown by name', () => {
    const p = planTicketImport(ticket({ partner_id: false, partner_name: '"Alex Clawson" <AClawson@becklar.com>', partner_email: false }), [], CTX);
    assert.equal(p.ticket.requester_name, 'Alex Clawson');
    assert.equal(p.ticket.requester_email, 'aclawson@becklar.com');
    assert.equal(p.ticket.customer_visible, true);
    assert.equal(p.messages[0].author_name, 'Alex Clawson');
    const both = planTicketImport(ticket({ partner_id: false, partner_name: '"Alex Clawson" <aclawson@becklar.com>', partner_email: '"alex clawson" <aclawson@becklar.com>' }), [], CTX);
    assert.equal(both.ticket.requester_email, 'aclawson@becklar.com');
    assert.equal(both.ticket.requester_name, 'Alex Clawson');
    const bare = planTicketImport(ticket({ partner_id: false, partner_name: 'ops@becklar.com', partner_email: false }), [], CTX);
    assert.equal(bare.ticket.requester_name, 'ops@becklar.com');
});

test('a customer with no email can be recorded but not written to', () => {
    const p = planTicketImport(ticket({ partner_email: false }), [], CTX);
    assert.equal(p.ticket.requester_name, 'Stephanie Robles');
    assert.equal(p.ticket.customer_visible, false);
});

test('Odoo notes stay internal notes, and attachments are mentioned', () => {
    const p = planTicketImport(ticket(), [
        { id: 9, res_id: 20443, date: '2026-11-28 10:00:00', email_from: '"Aaron Stewart" <astewart@bigview.ai>', author_id: [5, 'Aaron Stewart'], message_type: 'comment', subtype_id: [2, 'Note'], is_internal: true, body: '<p>Swapped the 180s on 510.</p>', attachment_ids: [1, 2] },
        { id: 10, res_id: 20443, date: '2026-11-28 11:00:00', email_from: false, author_id: [5, 'Aaron Stewart'], message_type: 'notification', subtype_id: false, is_internal: true, body: '', attachment_ids: [] },
    ], CTX);
    const note = p.messages.find(m => m.external_id === 'm9');
    assert.equal(note.internal, true);
    assert.equal(note.author_role, 'staff');
    assert.equal(note.body, 'Swapped the 180s on 510.\n\n(2 attachments in Odoo)');
    assert.equal(p.messages.some(m => m.external_id === 'm10'), false);
    assert.equal(p.ticket.awaiting_reply, true);   // a note does not answer the customer
});

test('two or three stars is urgent', () => {
    assert.equal(planTicketImport(ticket({ priority: '2' }), [], CTX).ticket.priority, 'urgent');
    assert.equal(planTicketImport(ticket({ priority: '3' }), [], CTX).ticket.priority, 'urgent');
    assert.equal(planTicketImport(ticket({ priority: '1' }), [], CTX).ticket.priority, 'normal');
});

test('stages map by meaning', () => {
    assert.equal(stageToStatus('New - Pending Assigned'), 'new');
    assert.equal(stageToStatus('In Progress'), 'open');
    assert.equal(stageToStatus('On Hold'), 'open');
    assert.equal(stageToStatus('Sent to On-Site Support'), 'open');
    assert.equal(stageToStatus('Pending Customer - Stops SLA'), 'waiting');
    assert.equal(stageToStatus('Resolved - Ready to review'), 'resolved');
    assert.equal(stageToStatus('Closed'), 'resolved');
});

test('a trailer is only read from text when it names exactly one known unit', () => {
    const known = new Set(['519', '554', '5017', 'rk211-207']);
    assert.equal(findUnitInText('Trailer 519 - intermittent power cuts on site', known), '519');
    assert.equal(findUnitInText('Replace both PTZs on Trailer 554', known), '554');
    assert.equal(findUnitInText('Investigate Midwest City Intrusion (519)', known), '519');
    assert.equal(findUnitInText('5017 Deploying between 11/30 and 12/3 to FL', known), '5017');
    assert.equal(findUnitInText('rk211-207 deployment', known), 'rk211-207');
    assert.equal(findUnitInText('Trailers Offline', known), null);
    assert.equal(findUnitInText('Swap 519 and 554', known), null);
    assert.equal(findUnitInText('Trailer 777 is down', known), null);
});

test('a ticket naming several trailers on one site is filed against that site', () => {
    const rows = [
        { key: 'a', unit: 'Trailer 510', trailer_id: 1, site_id: -18, site: { id: 17, name: 'Centennial, Colorado' }, customer: null },
        { key: 'b', unit: 'Trailer 512', trailer_id: 2, site_id: -19, site: { id: 17, name: 'Centennial, Colorado' }, customer: { id: 3, name: 'Garrett' } },
        { key: 'c', unit: 'Trailer 519', trailer_id: 3, site_id: 9, site: { id: 4, name: 'Midwest City' }, customer: null },
    ];
    const p = planTicketImport(ticket({ name: 'Garrett - Park Meadows T(510,512,515,555,571)' }), [], { ...CTX, rows });
    assert.equal(p.ticket.trailer_unit, null);
    assert.equal(p.ticket.job_site_id, 17);
    const split = planTicketImport(ticket({ name: 'Swap cameras between 510 and 519' }), [], { ...CTX, rows });
    assert.equal(split.ticket.job_site_id, null);
    assert.deepEqual(findUnitsInText('T(510,512,515)', new Set(['510', '512'])), ['510', '512']);
});

test('someone with an Odoo login is one of ours even from an unlisted email domain', () => {
    const users = new Map([[40, { name: 'Field Tech', login: 'tech@contractor.example', email: 'tech@contractor.example' }]]);
    const p = planTicketImport(ticket(), [email(5, '2026-11-28 09:00:00', '"Field Tech" <tech@contractor.example>', '<p>On my way.</p>')], { ...CTX, users });
    assert.equal(p.messages.find(m => m.external_id === 'm5').author_role, 'staff');
    assert.equal(p.ticket.awaiting_reply, false);
});

test('quoted blocks are removed even when nested, and unquoted text after them is kept', () => {
    assert.equal(messageText('<p>Top</p><blockquote><p>old</p><blockquote>older</blockquote><p>old2</p></blockquote><p>Bottom</p>'), 'Top\nBottom');
    assert.equal(stripQuoted('<div>a<br data-o-mail-quote="1">b</div>'), '<div>ab</div>');
    assert.equal(messageText('<div data-o-mail-quote-container="1"><span data-o-mail-quote="1">x</span></div>Hi'), 'Hi');
});

test('sender names and addresses are read from the From line', () => {
    assert.deepEqual(parseEmailFrom('"Yoselin A. Terrazas" <YTerrazas@becklar.com>'), { name: 'Yoselin A. Terrazas', email: 'yterrazas@becklar.com' });
    assert.deepEqual(parseEmailFrom('astewart@bigview.ai'), { name: null, email: 'astewart@bigview.ai' });
    assert.deepEqual(parseEmailFrom(false), { name: null, email: null });
});

test('staff are matched by email before name', () => {
    assert.equal(matchStaff({ name: 'A. Stewart', email: 'ASTEWART@bigview.ai' }, STAFF).id, 7);
    assert.equal(matchStaff({ name: 'caleb crump' }, STAFF).id, 8);
    assert.equal(matchStaff({ name: 'Nobody' }, STAFF), null);
    assert.equal(matchStaff(null, STAFF), null);
});
