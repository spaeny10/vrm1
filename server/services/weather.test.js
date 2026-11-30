// Weather for the map: which sites count as freezing, and that every site gets a reading.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fetchSolarIrradiance, freezeState, getCachedWeather, warmWeather } from './weather.js';
import { weatherCache } from '../state.js';

let calls;
function mockForecast({ now = 4, hourly = [4, 2, -3, 1], ok = true } = {}) {
    calls = [];
    globalThis.fetch = async (url) => {
        calls.push(String(url));
        if (!ok) return { ok: false, status: 503 };
        return {
            ok: true,
            json: async () => ({
                current: { temperature_2m: now, cloud_cover: 20, weather_code: 1, wind_speed_10m: 9 },
                hourly: { temperature_2m: hourly },
                daily: { time: ['2026-11-30'], shortwave_radiation_sum: [10.8], sunshine_duration: [18000], precipitation_sum: [0] },
            }),
        };
    };
}

beforeEach(() => { weatherCache.clear(); mockForecast(); });

test('a site at or below the threshold right now is freezing now', () => {
    assert.equal(freezeState(-3, -8, 0), 'now');
    assert.equal(freezeState(0, 5, 0), 'now');
});

test('a site above freezing that will drop below within 24 hours is a forecast freeze', () => {
    assert.equal(freezeState(4, -2, 0), 'forecast');
    assert.equal(freezeState(4, 0, 0), 'forecast');
});

test('a site that stays above the threshold is clear', () => {
    assert.equal(freezeState(4, 1, 0), 'clear');
    assert.equal(freezeState(12, null, 0), 'clear');
});

test('no temperature means no verdict, never "clear"', () => {
    assert.equal(freezeState(null, null, 0), null);
    assert.equal(freezeState(undefined, undefined, 0), null);
    assert.equal(freezeState(NaN, null, 0), null);
});

test('the threshold can be raised for a safety margin', () => {
    assert.equal(freezeState(1.5, 1, 2), 'now');
    assert.equal(freezeState(1.5, 1, 0), 'clear');
});

test('a forecast records the coldest hour of the next 24', async () => {
    const w = await fetchSolarIrradiance(38.8, -104.8);
    assert.equal(w.temperature_current, 4);
    assert.equal(w.temperature_low_24h, -3);
    assert.match(calls[0], /hourly=temperature_2m/);
    assert.match(calls[0], /forecast_hours=24/);
});

test('warming fetches each place once, however many sites share it', async () => {
    const sites = [
        { latitude: 38.81, longitude: -104.79 },
        { latitude: '38.83', longitude: '-104.82' },   // same 0.1° square, numeric strings from the DB
        { latitude: 37.69, longitude: -97.33 },
        { latitude: null, longitude: -97.33 },
        { latitude: 'x', longitude: 2 },
    ];
    const warm = warmWeather(sites);
    assert.equal(warm.missing, 2);
    await warm.done;
    assert.equal(calls.length, 2);
    assert.equal(getCachedWeather(38.83, -104.82).temperature_low_24h, -3);
});

test('warming leaves fresh readings alone', async () => {
    await warmWeather([{ latitude: 38.8, longitude: -104.8 }]).done;
    const again = warmWeather([{ latitude: 38.8, longitude: -104.8 }]);
    assert.equal(again.missing, 0);
    assert.equal(again.queued, 0);
    await again.done;
    assert.equal(calls.length, 1);
});

test('two callers asking for the same place share one request', async () => {
    const [a, b] = await Promise.all([fetchSolarIrradiance(35.5, -97.5), fetchSolarIrradiance(35.5, -97.5)]);
    assert.equal(calls.length, 1);
    assert.equal(a, b);
});

test('a failed forecast leaves the site without a temperature, so it is not judged', async () => {
    mockForecast({ ok: false });
    const w = await fetchSolarIrradiance(35.5, -97.5);
    assert.equal(w.data_source, 'astronomical');
    assert.equal(freezeState(w.temperature_current, w.temperature_low_24h, 0), null);
});
