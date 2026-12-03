// Speed tests read from InControl: what is kept, and which routers are asked.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

mock.module('../db.js', { namedExports: { saveSpeedTests: async () => 0, lastSpeedTestTimes: async () => new Map() } });
const { readSpeedTests, readSpeedBars, speedTestsToAsk } = await import('./speedTests.js');

const HOUR = 3600000, DAY = 24 * HOUR;

// As production gave them for one router (Trailer 5016's)
const REPORTS = [
    { group_id: 1, device_id: 180, profile_id: 1, profile_name: 'Unnamed profile', sn: '1937-AAAA-0001', unixtime: 1795726800, report_id: '19833652403395537', data: [{ type: 'speedtest', up: 58.19, down: 392.48, duration: 38, sent: 0, received: 0, unit: 'Mbps', success: true }] },
    { group_id: 1, device_id: 180, profile_id: 1, profile_name: 'Unnamed profile', sn: '1937-AAAA-0001', unixtime: 1795813201, report_id: '19920054065940034', data: [{ type: 'speedtest', up: 6.2, down: 31.75, duration: 41, sent: 0, received: 0, unit: 'Mbps', success: false }] },
];

test('a router\'s results are kept as InControl gave them', () => {
    const rows = readSpeedTests(REPORTS);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], { report_id: '19833652403395537', router_id: 180, sn: '1937-AAAA-0001', taken_at: 1795726800000, profile_id: 1, profile_name: 'Unnamed profile', down_mbps: 392.48, up_mbps: 58.19, duration_s: 38, success: true });
    assert.deepEqual([rows[1].down_mbps, rows[1].up_mbps, rows[1].success], [31.75, 6.2, false]);
});

test('only speed tests are kept, and a figure that can\'t be read is unknown', () => {
    // a SpeedFusion score result is not a speed test
    assert.deepEqual(readSpeedTests([{ report_id: 'a', device_id: 1, unixtime: 1795726800, data: [{ type: 'speedfusion_score', score: 80 }] }]), []);
    // two tests in one report keep separate ids
    const two = readSpeedTests([{ report_id: 'b', device_id: 1, unixtime: 1795726800, data: [{ type: 'speedtest', down: 100, up: 20, unit: 'Mbps', success: true }, { type: 'speedtest', down: 50, up: 10, unit: 'Mbps', success: true }] }]);
    assert.deepEqual(two.map(x => x.report_id), ['b', 'b:1']);
    // other units are converted; an unknown unit is not guessed at
    const units = readSpeedTests([{ report_id: 'c', device_id: 1, unixtime: 1795726800, data: [{ type: 'speedtest', down: 48200, up: 9100, unit: 'kbps', success: false }] }, { report_id: 'd', device_id: 1, unixtime: 1795726800, data: [{ type: 'speedtest', down: 5, up: 1, unit: 'furlongs', success: true }] }]);
    assert.deepEqual([units[0].down_mbps, units[0].up_mbps], [48.2, 9.1]);
    assert.deepEqual([units[1].down_mbps, units[1].up_mbps, units[1].success], [null, null, true]);
    // a failed test with nothing measured, and a result InControl did not judge
    const bare = readSpeedTests([{ report_id: 'e', device_id: 1, unixtime: 1795726800, data: [{ type: 'speedtest', unit: 'Mbps' }] }])[0];
    assert.deepEqual([bare.down_mbps, bare.up_mbps, bare.duration_s, bare.success], [null, null, null, null]);
    // no id or no time: nothing to keep it by
    assert.deepEqual(readSpeedTests([{ device_id: 1, unixtime: 1795726800, data: [{ type: 'speedtest' }] }, { report_id: 'f', device_id: 1, data: [{ type: 'speedtest' }] }]), []);
    assert.deepEqual(readSpeedTests(null), []);
    assert.deepEqual(readSpeedTests({ error: 'nope' }), []);
});

test('the bar a test is held to comes from the profile, as InControl applies it', () => {
    // the group's profiles, as production gave them
    const bars = readSpeedBars([
        { profile_id: 1, name: 'Unnamed profile', enabled: true, primary_connection: 'cellular_wan', test_types: [{ test_type: 'speedtest', upload_fail_rate: 10000, download_fail_rate: 50000 }], schedules: [{ schedule_type: 'daily', hour: 14, minute: 0 }] },
        { profile_id: 4, name: 'SpeedFusion Score Test', enabled: true, test_types: [{ test_type: 'speedfusion_score' }], schedules: [{ schedule_type: 'daily', hour: 0, minute: 0 }] },
    ]);
    assert.deepEqual([...bars.keys()], [1]);
    // set as 50,000 and 10,000 kbps: in the results' Mbps that is 48.83 and 9.77 (a 48.87 passed, a 48.82 failed)
    assert.deepEqual(bars.get(1), { name: 'Unnamed profile', enabled: true, down_mbps: 48.83, up_mbps: 9.77, set_down_kbps: 50000, set_up_kbps: 10000, schedule: { type: 'daily', hour: 14, minute: 0 } });
    // a speed test with no bar set
    assert.deepEqual(readSpeedBars([{ profile_id: 9, test_types: [{ test_type: 'speedtest' }] }]).get(9), { name: null, enabled: true, down_mbps: null, up_mbps: null, set_down_kbps: null, set_up_kbps: null, schedule: null });
    assert.equal(readSpeedBars(null).size, 0);
});

test('a router is asked when a new daily test could be there, and an offline one only once', () => {
    const now = Date.UTC(2026, 11, 3, 22, 0);
    const routers = [
        { id: 1, name: 'Trailer 501', online: true },     // never asked
        { id: 2, name: 'Trailer 502', online: true },     // last test 3 hours ago
        { id: 3, name: 'Trailer 503', online: true },     // last test yesterday afternoon
        { id: 4, name: 'Trailer 504', online: false },    // offline, never asked
        { id: 5, name: 'Trailer 505', online: false },    // offline, already asked this run of the server
        { id: 6, name: 'Trailer 506', online: false },    // offline, has history
        { name: 'no id' },
    ];
    const last = new Map([[2, now - 3 * HOUR], [3, now - 25 * HOUR], [6, now - 9 * DAY]]);
    const todo = speedTestsToAsk(routers, last, new Set([5]), now);
    assert.deepEqual(todo.map(r => r.id), [1, 3, 4]);
    // the first time: as far back as InControl may hold
    assert.equal(todo[0].from, now - 120 * DAY);
    // after that: from a little before the last one kept, so none is missed
    assert.equal(todo[1].from, now - 25 * HOUR - 2 * DAY);
    assert.equal(todo[2].online, false);
});
