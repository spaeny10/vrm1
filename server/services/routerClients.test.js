// What is plugged into each router: which client is what, and what a router's list says about its trailer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyClient, standardCameras, groupClients, mergePoll, summarizeRouter, trackShortfall, cerboLinkNote, cerbosOnOtherRouters, CAMERA_GRACE_MS } from './routerClients.js';

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-01T12:00:00Z');

// InControl's rows, as they come
const api = (routerId, name, mac, extra = {}) => ({ client_id: `${routerId}-${mac}`, mac, device: { id: routerId, name }, status: 'active', active: true, connection_type: 'ethernet', ...extra });
const cam = (id, name, n) => api(id, name, `1C:C3:16:00:00:0${n}`, { manufacturer: 'Xiamen Milesight IoT Co., Ltd.', ip: `192.168.50.${34 + n}` });
const sw = (id, name) => api(id, name, '84:E5:D8:00:00:01', { manufacturer: 'Guangdong UNIPOE IoT Technology Co.,Ltd.', ip: '192.168.50.2' });
const cerbo = (id, name, signal = -81) => api(id, name, '68:4E:05:00:00:01', { manufacturer: 'HUNAN FN-LINK TECHNOLOGY LIMITED', name: 'einstein', connection_type: 'wireless', ssid: 'BigView IoT', signal, ip: '192.168.50.171' });
const seen = (rows) => [...groupClients(rows).values()][0]?.clients || [];

// One router followed through a series of polls, five minutes apart unless told otherwise
function follow(unit, polls, step = 5 * MIN) {
    let entry, now = T0;
    for (const rows of polls) {
        entry = mergePoll(entry, rows ? seen(rows) : null, now, unit);
        entry = trackShortfall(entry, unit, now);
        now += step;
    }
    return { entry, now: now - step };
}
const full = (id, name, cams = 4) => [...Array.from({ length: cams }, (_, i) => cam(id, name, i + 1)), sw(id, name), cerbo(id, name)];

test('a client is a camera, a Cerbo, a switch or something else, going by what InControl says of it', () => {
    assert.equal(classifyClient({ manufacturer: 'Xiamen Milesight IoT Co., Ltd.' }), 'camera');
    assert.equal(classifyClient({ name: 'einstein', manufacturer: 'HUNAN FN-LINK TECHNOLOGY LIMITED', connection_type: 'wireless' }), 'cerbo');
    assert.equal(classifyClient({ name: 'cerbo548', manufacturer: 'IEEE Registration Authority', connection_type: 'ethernet' }), 'cerbo');   // renamed, and wired
    assert.equal(classifyClient({ manufacturer: 'FN-LINK TECHNOLOGY Ltd.', connection_type: 'wireless' }), 'cerbo');                       // no name given
    assert.equal(classifyClient({ manufacturer: 'Guangdong UNIPOE IoT Technology Co.,Ltd.' }), 'switch');
    assert.equal(classifyClient({ name: 'iPhone', manufacturer: 'Apple' }), 'other');
    assert.equal(classifyClient({}), 'other');
});

test('the standard trailer carries four cameras; hubs and kits carry what they carry', () => {
    assert.equal(standardCameras('Trailer 548'), 4);
    assert.equal(standardCameras('trailer 515 '), 4);
    assert.equal(standardCameras('RK211-204'), null);
    assert.equal(standardCameras('JS-HQHUB'), null);
    assert.equal(standardCameras(null), null);
});

test('only connected clients are taken from InControl’s list, grouped by router', () => {
    const g = groupClients([cam(61, 'Trailer 585', 1), cam(61, 'Trailer 585', 2), { ...cam(61, 'Trailer 585', 3), active: false, status: 'inactive' }, cam(70, 'Trailer 549', 1), { mac: 'x' }]);
    assert.equal(g.size, 2);
    assert.equal(g.get(61).clients.length, 2);
    assert.equal(g.get(61).name, 'Trailer 585');
    // one device listed twice on a router is one device, and the fuller entry is the one kept
    const twice = groupClients([cam(61, 'Trailer 585', 1), { ...cam(61, 'Trailer 585', 1), ip: null }, { ...cerbo(61, 'Trailer 585'), name: undefined, signal: undefined }, cerbo(61, 'Trailer 585')]);
    assert.equal(twice.get(61).clients.length, 2);
    assert.equal(twice.get(61).clients.find(c => c.kind === 'camera').ip, '192.168.50.35');
    assert.equal(twice.get(61).clients.find(c => c.kind === 'cerbo').signal, -81);
    assert.deepEqual(g.get(70).clients[0], { mac: '1C:C3:16:00:00:01', kind: 'camera', name: null, manufacturer: 'Xiamen Milesight IoT Co., Ltd.', connection: 'ethernet', ip: '192.168.50.35', ssid: null, signal: null });
});

test('a trailer with all its cameras and its Cerbo on Wi-Fi', () => {
    const { entry, now } = follow('Trailer 585', [full(61, 'Trailer 585')]);
    const s = summarizeRouter(entry, { unit: 'Trailer 585', now });
    assert.equal(s.listed, true);
    assert.deepEqual(s.cameras, { connected: 4, expected: 4, missing: 0, missing_for_ms: 0, gone: [] });
    assert.deepEqual(s.cerbo, { connected: true, connection: 'wifi', signal: -81, ssid: 'BigView IoT', last_seen: now });
    assert.equal(s.clients, 6);
});

test('a standard trailer that has only ever shown three cameras is one short', () => {
    // Trailer 548: its fourth camera has been gone for months, so OMNI has never seen it
    const { entry, now } = follow('Trailer 548', [full(60, 'Trailer 548', 3), full(60, 'Trailer 548', 3)]);
    const s = summarizeRouter(entry, { unit: 'Trailer 548', now });
    assert.equal(s.cameras.connected, 3);
    assert.equal(s.cameras.expected, 4);
    assert.equal(s.cameras.missing, 1);
    assert.deepEqual(s.cameras.gone, []);                      // which one can't be said: it was never seen
    // the same three on a kit with no standard count is simply a kit with three cameras
    const kit = follow('RK211-204', [full(90, 'RK211-204', 3)]);
    assert.equal(summarizeRouter(kit.entry, { unit: 'RK211-204', now: kit.now }).cameras.missing, 0);
});

test('a camera that drops off is named, and counts as a fault only once it has stayed gone', () => {
    const all = full(61, 'Trailer 585'), three = all.filter(c => c.mac !== '1C:C3:16:00:00:03');
    let { entry, now } = follow('Trailer 585', [all, all, three]);
    let s = summarizeRouter(entry, { unit: 'Trailer 585', now });
    assert.equal(s.cameras.missing, 1);
    assert.deepEqual(s.cameras.gone.map(g => g.ip), ['192.168.50.37']);
    assert.equal(s.cameras.gone[0].last_seen, T0 + 5 * MIN);
    assert.ok(s.cameras.missing_for_ms < CAMERA_GRACE_MS, 'just gone: a reboot, so far');
    // still gone forty minutes later
    ({ entry, now } = follow('Trailer 585', [all, all, three, three, three, three, three, three, three, three, three]));
    s = summarizeRouter(entry, { unit: 'Trailer 585', now });
    assert.ok(s.cameras.missing_for_ms >= CAMERA_GRACE_MS, `gone for ${s.cameras.missing_for_ms / MIN} minutes`);
    // and back again: nothing missing, and the clock is reset
    ({ entry, now } = follow('Trailer 585', [all, three, three, three, three, three, three, three, three, all]));
    s = summarizeRouter(entry, { unit: 'Trailer 585', now });
    assert.equal(s.cameras.missing, 0);
    assert.equal(entry.short_since, null);
});

test('a trailer that usually shows more than four is held to what it has shown this week', () => {
    // Trailer 553 runs seven cameras
    const { entry, now } = follow('Trailer 553', [full(62, 'Trailer 553', 7), full(62, 'Trailer 553', 6)]);
    const s = summarizeRouter(entry, { unit: 'Trailer 553', now });
    assert.equal(s.cameras.expected, 7);
    assert.equal(s.cameras.missing, 1);
});

test('swapping a camera for a new one is not a missing camera', () => {
    const before = full(61, 'Trailer 585');
    const after = [...before.filter(c => c.mac !== '1C:C3:16:00:00:02'), api(61, 'Trailer 585', '1C:C3:16:AA:BB:CC', { manufacturer: 'Xiamen Milesight IoT Co., Ltd.', ip: '192.168.50.36' })];
    const { entry, now } = follow('Trailer 585', [before, after, after]);
    const s = summarizeRouter(entry, { unit: 'Trailer 585', now });
    assert.equal(s.cameras.connected, 4);
    assert.equal(s.cameras.missing, 0);
});

test('a router that lists nothing is not a trailer with no cameras', () => {
    // never listed
    assert.deepEqual(summarizeRouter(undefined, { unit: 'Trailer 5017' }), { listed: false, cameras: null, cerbo: null, clients: 0 });
    // listed once, then nothing: what was known is kept, and nothing is judged
    const { entry, now } = follow('Trailer 585', [full(61, 'Trailer 585'), null, null]);
    const s = summarizeRouter(entry, { unit: 'Trailer 585', now });
    assert.equal(s.listed, false);
    assert.equal(entry.clients.size, 6);
    assert.equal(entry.short_since, null);
});

test('the Cerbo: on Wi-Fi, gone from the router, or never seen on it', () => {
    const withCerbo = full(70, 'Trailer 549'), without = withCerbo.filter(c => c.name !== 'einstein');
    let { entry, now } = follow('Trailer 549', [withCerbo, without, without], HOUR);
    let s = summarizeRouter(entry, { unit: 'Trailer 549', now });
    assert.deepEqual(s.cerbo, { connected: false, connection: 'wifi', signal: null, ssid: 'BigView IoT', last_seen: T0 });
    assert.equal(cerboLinkNote(s.cerbo, true, now), 'the Cerbo is not connected to the router (last on it 2h ago)');
    ({ entry, now } = follow('Trailer 556', [without]));
    s = summarizeRouter(entry, { unit: 'Trailer 556', now });
    assert.equal(s.cerbo, null);
    assert.equal(cerboLinkNote(s.cerbo, true, now), 'the Cerbo is not connected to the router');
    assert.equal(cerboLinkNote({ connected: true, connection: 'wifi', signal: -81 }, true), "the Cerbo is on the router's Wi-Fi at -81 dBm (weak) but not reporting");
    assert.equal(cerboLinkNote({ connected: true, connection: 'wifi', signal: -60 }, true), "the Cerbo is on the router's Wi-Fi at -60 dBm but not reporting");
    assert.equal(cerboLinkNote({ connected: true, connection: 'ethernet', signal: null }, true), 'the Cerbo is plugged into the router but not reporting');
    assert.equal(cerboLinkNote(null, false), null);                                  // the router has not listed its devices: say nothing
});

test('devices gone a month are forgotten, and a week-old peak no longer sets the bar', () => {
    let entry = mergePoll(undefined, seen(full(90, 'RK211-204', 3)), T0, 'RK211-204');
    entry = mergePoll(entry, seen(full(90, 'RK211-204', 2)), T0 + 31 * DAY, 'RK211-204');
    assert.equal([...entry.clients.values()].filter(c => c.kind === 'camera').length, 2);
    const s = summarizeRouter(entry, { unit: 'RK211-204', now: T0 + 31 * DAY });
    assert.equal(s.cameras.expected, 2);
    assert.equal(s.cameras.missing, 0);
});

test('a Cerbo recorded on one trailer and plugged into another\'s router is found by its address', () => {
    const NOW = 1796147604793;
    const cerbo = (mac, last_seen = NOW) => ({ mac, kind: 'cerbo', connection: 'ethernet', last_seen, first_seen: last_seen });
    const entry = (name, ...clients) => ({ name, at: NOW, clients: new Map(clients.map(c => [c.mac, c])) });
    const entries = new Map([
        [14, entry('Trailer 507', cerbo('C0:61:9A:BA:D0:02'), { mac: 'AA:BB:CC:00:00:01', kind: 'camera', last_seen: NOW })],
        [126, entry('Trailer 607')],
        [200, entry('Trailer 516N', cerbo('C0:61:9A:BA:CA:59'))],
        [16, entry('Trailer 516')],
        [30, entry('Trailer 601', cerbo('C0:61:9A:00:06:01'))],
    ]);
    const ids = { 905706: 'c0619abad002', 900516: 'c0619abaca59', 900601: 'c0619a000601', 900550: 'c0619a000550' };
    const units = [
        { unit: 'Trailer 507', site_id: -14, router_id: 14 }, { unit: 'Trailer 607', site_id: 905706, router_id: 126 },
        { unit: 'Trailer 516', site_id: 900516, router_id: 16 }, { unit: 'Trailer 516N', site_id: -200, router_id: 200 },
        { unit: 'Trailer 601', site_id: 900601, router_id: 30 },        // on its own router
        { unit: 'Trailer 550', site_id: 900550, router_id: 31 },        // on Wi-Fi: its address is not on any list
    ];
    const found = cerbosOnOtherRouters(units, (id) => ids[id], entries, NOW);
    assert.deepEqual(found.map(x => [x.unit, x.on_unit]), [['Trailer 607', 'Trailer 507'], ['Trailer 516', 'Trailer 516N']]);
    // a sighting more than a day old proves nothing about now
    assert.equal(cerbosOnOtherRouters(units, (id) => ids[id], new Map([[14, entry('Trailer 507', cerbo('C0:61:9A:BA:D0:02', NOW - 2 * 86400000))]]), NOW).length, 0);
    assert.equal(cerbosOnOtherRouters().length, 0);
});
