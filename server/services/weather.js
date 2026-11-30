import { FREEZE_THRESHOLD_C, WEATHER_CACHE_TTL } from '../config.js';
import { weatherCache } from '../state.js';

// ============================================================
// Weather / Solar Irradiance (Open-Meteo, free, no API key)
// ============================================================
export function weatherCacheKey(latitude, longitude) {
    return `${Math.round(latitude * 10) / 10},${Math.round(longitude * 10) / 10}`;
}

// Cached weather for a location without triggering a fetch
export function getCachedWeather(latitude, longitude) {
    return weatherCache.get(weatherCacheKey(latitude, longitude))?.data || null;
}

// Whether a site is freezing: 'now' when the air is at or below the threshold,
// 'forecast' when it will be within 24 hours, 'clear' when neither, and null
// when there is no temperature to judge by.
export function freezeState(tempNow, low24h, threshold = FREEZE_THRESHOLD_C) {
    const now = typeof tempNow === 'number' && !Number.isNaN(tempNow) ? tempNow : null;
    const low = typeof low24h === 'number' && !Number.isNaN(low24h) ? low24h : null;
    if (now === null && low === null) return null;
    if (now !== null && now <= threshold) return 'now';
    if (low !== null && low <= threshold) return 'forecast';
    return 'clear';
}

// Requests already on their way, so two callers asking for the same place share one
const inFlight = new Map();

// Fetch weather for every listed place that has none or whose reading has expired.
// Returns at once: `missing` is how many places had no reading at all, and `done`
// resolves when the fetches finish (it never rejects).
export function warmWeather(locations, { concurrency = 8 } = {}) {
    const todo = new Map();
    let missing = 0;
    for (const loc of locations) {
        const lat = Number(loc.latitude), lon = Number(loc.longitude);
        if (loc.latitude == null || loc.longitude == null || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const key = weatherCacheKey(lat, lon);
        if (todo.has(key)) continue;
        const cached = weatherCache.get(key);
        if (cached && Date.now() - cached.fetchedAt < WEATHER_CACHE_TTL) continue;
        if (!cached) missing++;
        todo.set(key, [lat, lon]);
    }
    const queue = [...todo.values()];
    const worker = async () => {
        while (queue.length) {
            const [lat, lon] = queue.shift();
            await fetchSolarIrradiance(lat, lon);
        }
    };
    const done = Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    return { missing, queued: todo.size, done };
}

export async function fetchSolarIrradiance(latitude, longitude) {
    const cacheKey = weatherCacheKey(latitude, longitude);
    const cached = weatherCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < WEATHER_CACHE_TTL) {
        return cached.data;
    }
    if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);
    const request = loadWeather(latitude, longitude, cacheKey).finally(() => inFlight.delete(cacheKey));
    inFlight.set(cacheKey, request);
    return request;
}

async function loadWeather(latitude, longitude, cacheKey) {
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}`
            + `&daily=shortwave_radiation_sum,sunshine_duration,temperature_2m_max,temperature_2m_min,precipitation_sum,weather_code`
            + `&current=cloud_cover,temperature_2m,weather_code,wind_speed_10m`
            + `&hourly=temperature_2m&forecast_hours=24`
            + `&timezone=auto&forecast_days=3`;
        const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
        const json = await res.json();

        const radiationMJ = json.daily?.shortwave_radiation_sum?.[0] ?? null;
        const sunshineSec = json.daily?.sunshine_duration?.[0] ?? null;
        const cloudCover = json.current?.cloud_cover ?? null;
        // Coldest hour of the next 24, for the freezing check
        const next24 = (json.hourly?.temperature_2m || []).filter(v => typeof v === 'number');

        const data = {
            peak_sun_hours: radiationMJ !== null ? Math.round((radiationMJ / 3.6) * 100) / 100 : null,
            sunshine_hours: sunshineSec !== null ? Math.round((sunshineSec / 3600) * 10) / 10 : null,
            cloud_cover_pct: cloudCover,
            data_source: 'open-meteo',
            temperature_current: json.current?.temperature_2m ?? null,
            temperature_low_24h: next24.length ? Math.min(...next24) : null,
            weather_code: json.current?.weather_code ?? null,
            wind_speed_kmh: json.current?.wind_speed_10m ?? null,
            precipitation_mm: json.daily?.precipitation_sum?.[0] ?? null,
            forecast_3d: json.daily ? {
                dates: json.daily.time,
                weather_codes: json.daily.weather_code,
                temp_max: json.daily.temperature_2m_max,
                temp_min: json.daily.temperature_2m_min,
                radiation: json.daily.shortwave_radiation_sum,
                precipitation: json.daily.precipitation_sum,
            } : null,
        };

        weatherCache.set(cacheKey, { data, fetchedAt: Date.now() });
        return data;
    } catch (err) {
        // Fallback to astronomical calculation
        const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0)) / 86400000);
        const fallback = {
            peak_sun_hours: computeAstronomicalPSH(latitude, dayOfYear),
            sunshine_hours: null,
            cloud_cover_pct: null,
            data_source: 'astronomical',
        };
        weatherCache.set(cacheKey, { data: fallback, fetchedAt: Date.now() - WEATHER_CACHE_TTL + 600000 }); // retry in 10 min
        return fallback;
    }
}

export function computeAstronomicalPSH(latitude, dayOfYear) {
    const toRad = (deg) => deg * Math.PI / 180;
    const toDeg = (rad) => rad * 180 / Math.PI;
    // Solar declination angle
    const declination = 23.45 * Math.sin(toRad(360 / 365 * (284 + dayOfYear)));
    const latRad = toRad(latitude);
    const declRad = toRad(declination);
    // Sunset hour angle
    const cosOmega = -Math.tan(latRad) * Math.tan(declRad);
    if (cosOmega > 1) return 0;   // polar night
    if (cosOmega < -1) return 12; // midnight sun
    const omega = toDeg(Math.acos(cosOmega));
    // Day length in hours
    const dayLength = 2 * omega / 15;
    // Clear-sky PSH estimate (atmospheric attenuation ~60%)
    return Math.round(dayLength * 0.60 * 100) / 100;
}
