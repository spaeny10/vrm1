// Weather for the map: which sites count as freezing, and that every site gets a reading.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fetchSolarIrradiance, freezeState, getCachedWeather, warmWeather, readForecast, fetchSiteForecast } from './weather.js';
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

// ---- The site page's weather ----

// Hour by hour for the two days, on the site's clock. It is 10:15 on the first day.
const SUN_1 = [0, 0, 0, 0, 0, 0, 0, 0, 12, 96, 151, 204, 245, 269, 255, 184, 121, 40, 1, 0, 0, 0, 0, 0];
const SUN_2 = [0, 0, 0, 0, 0, 0, 0, 0, 5, 30, 61, 88, 102, 97, 80, 52, 21, 6, 0, 0, 0, 0, 0, 0];
const TEMPS = Array.from({ length: 48 }, () => 2);
TEMPS[3] = -9;        // before now: not part of the next 24 hours
TEMPS[20] = -4.1;     // tonight
TEMPS[40] = -12;      // tomorrow afternoon, more than 24 hours away
const HOURLY = {
    time: ['2026-12-03', '2026-12-04'].flatMap(day => Array.from({ length: 24 }, (_, h) => `${day}T${String(h).padStart(2, '0')}:00`)),
    temperature_2m: TEMPS, shortwave_radiation: [...SUN_1, ...SUN_2],
};

// Open-Meteo's answer for a site, cut to two days
const WEEK = {
    latitude: 37.68, longitude: -97.03, elevation: 402, timezone: 'America/Chicago', timezone_abbreviation: 'CST', utc_offset_seconds: -21600,
    current: { time: '2026-12-03T10:15', temperature_2m: 3.4, apparent_temperature: -0.8, relative_humidity_2m: 62, cloud_cover: 75, weather_code: 3, is_day: 1, wind_speed_10m: 22.3, wind_gusts_10m: 41, wind_direction_10m: 340, precipitation: 0, shortwave_radiation: 144 },
    hourly: HOURLY,
    daily: {
        time: ['2026-12-03', '2026-12-04'], weather_code: [3, 71], temperature_2m_max: [5.1, 0.4], temperature_2m_min: [-4.1, -7],
        precipitation_sum: [0, 4.2], precipitation_probability_max: [5, 80], snowfall_sum: [0, 3.1],
        wind_speed_10m_max: [28, 35], wind_gusts_10m_max: [48, 61], shortwave_radiation_sum: [9.36, 3.6], sunshine_duration: [21600, 1800],
        sunrise: ['2026-12-03T07:29', '2026-12-04T07:30'], sunset: ['2026-12-03T17:10', '2026-12-04T17:10'],
    },
};

test('a site forecast is read as Open-Meteo gives it, with the sun a panel will get', () => {
    const w = readForecast(WEEK, 0);
    assert.deepEqual(w.current, { time: '2026-12-03T10:15', temperature_c: 3.4, feels_like_c: -0.8, humidity_pct: 62, cloud_cover_pct: 75, weather_code: 3, is_day: true, wind_kmh: 22.3, gust_kmh: 41, wind_from_deg: 340, precipitation_mm: 0, irradiance_wm2: 144 });
    assert.deepEqual([w.timezone, w.timezone_abbreviation, w.grid.latitude], ['America/Chicago', 'CST', 37.68]);
    // above freezing now, below it tonight
    assert.deepEqual([w.low_24h_c, w.freeze, w.freeze_threshold_c], [-4.1, 'forecast', 0]);
    assert.equal(w.days.length, 2);
    assert.deepEqual(w.days[1], { date: '2026-12-04', weather_code: 71, high_c: 0.4, low_c: -7, precipitation_mm: 4.2, precipitation_chance_pct: 80, snow_cm: 3.1, wind_max_kmh: 35, gust_max_kmh: 61, peak_sun_hours: 1, irradiance_kwh_m2: 1, irradiance_peak_wm2: 102, irradiance_hourly_wm2: SUN_2, sunshine_hours: 0.5, sunrise: '2026-12-04T07:30', sunset: '2026-12-04T17:10' });
    // the sun on a flat surface: 9.36 MJ/m² is 2.6 kWh/m², which is 2.6 peak sun hours
    assert.deepEqual([w.days[0].peak_sun_hours, w.days[0].irradiance_kwh_m2, w.days[0].irradiance_peak_wm2], [2.6, 2.6, 269]);
    assert.deepEqual(w.days[0].irradiance_hourly_wm2, SUN_1);
});

test('a figure Open-Meteo leaves out is unknown, not zero', () => {
    const w = readForecast({ ...WEEK, current: { time: '2026-12-03T10:15', temperature_2m: 3.4 }, hourly: undefined, daily: { time: ['2026-12-03'], temperature_2m_max: [5.1], precipitation_probability_max: [null] } }, 0);
    assert.deepEqual([w.current.wind_kmh, w.current.is_day, w.current.irradiance_wm2, w.low_24h_c, w.freeze], [null, null, null, null, 'clear']);
    assert.deepEqual([w.days[0].irradiance_kwh_m2, w.days[0].irradiance_peak_wm2, w.days[0].irradiance_hourly_wm2], [null, null, null]);
    // an hour Open-Meteo has no figure for stays empty in the day's curve
    const gap = readForecast({ ...WEEK, hourly: { ...HOURLY, shortwave_radiation: [...SUN_1.slice(0, 12), null, ...SUN_1.slice(13), ...SUN_2] } }, 0);
    assert.deepEqual([gap.days[0].irradiance_hourly_wm2[12], gap.days[0].irradiance_peak_wm2], [null, 269]);
    // hours without their times (an older answer): the first 24 are the next 24
    assert.equal(readForecast({ ...WEEK, hourly: { temperature_2m: [3.4, 4, 2, -2.5, -4.1, 1] } }, 0).low_24h_c, -4.1);
    assert.deepEqual([w.days[0].high_c, w.days[0].low_c, w.days[0].precipitation_chance_pct, w.days[0].peak_sun_hours, w.days[0].sunrise], [5.1, null, null, null, null]);
    // nothing to show at all
    assert.equal(readForecast({ current: { temperature_2m: 3 } }), null);
    assert.equal(readForecast({ daily: { time: [] }, current: {} }), null);
    assert.equal(readForecast(null), null);
});

test('a site forecast is asked for once, and when Open-Meteo is down there is none rather than a guess', async () => {
    let asked = [];
    globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, json: async () => WEEK }; };
    const first = await fetchSiteForecast(41.2565, -95.9345);
    assert.equal(first.current.temperature_c, 3.4);
    assert.ok(first.fetched_at > 0 && !first.stale);
    assert.match(asked[0], /forecast_days=7/);
    // the same spot again: from memory
    await fetchSiteForecast(41.2561, -95.9349);
    assert.equal(asked.length, 1);
    // somewhere Open-Meteo can't be reached for, with nothing kept
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    assert.equal(await fetchSiteForecast(29.7604, -95.3698), null);
    // no position, no weather
    assert.equal(await fetchSiteForecast(null, null), null);
});
