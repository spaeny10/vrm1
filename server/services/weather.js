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

// ============================================================
// A site's weather now and for the week ahead, for the site page.
// Read from Open-Meteo for the site's own position and kept for half
// an hour. Nothing is estimated: when Open-Meteo can't be reached
// the last reading is shown with its age for up to three hours, and
// after that there is no weather to show.
// ============================================================
const FORECAST_TTL = 30 * 60 * 1000;
const FORECAST_KEEP = 3 * 60 * 60 * 1000;
const forecastCache = new Map();      // "lat,lng" to two decimals -> { data, fetchedAt }
const forecastInFlight = new Map();

// Open-Meteo's answer as the site page shows it, or null when it has no weather in it.
// Temperatures °C, wind km/h, rain mm, snow cm, as Open-Meteo gives them; the page converts.
// Solar irradiance is global horizontal (the sun on a flat surface): W/m² now and hour by hour,
// kWh/m² for a day (which is the same number as the day's peak sun hours).
export function readForecast(json, threshold = FREEZE_THRESHOLD_C) {
    const c = json?.current, d = json?.daily;
    if (!c || !d || !Array.isArray(d.time) || d.time.length === 0) return null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const at = (list, i) => num(list?.[i]);
    const tenth = (v) => (v == null ? null : Math.round(v * 10) / 10);
    // Hour by hour for the whole week, on the site's own clock. The next 24 hours start at the hour it is now.
    const hours = Array.isArray(json.hourly?.time) ? json.hourly.time.map(String) : null;
    const hourNow = hours && c.time ? hours.findIndex(t => t >= `${String(c.time).slice(0, 13)}:00`) : 0;
    const from = hourNow < 0 ? (hours ? hours.length : 0) : hourNow;
    const next24 = (json.hourly?.temperature_2m || []).slice(from, from + 24).filter(v => typeof v === 'number');
    const low24 = next24.length ? Math.min(...next24) : null;
    const sun = Array.isArray(json.hourly?.shortwave_radiation) ? json.hourly.shortwave_radiation : null;
    const sunOn = (date) => {
        if (!hours || !sun) return null;
        const list = [];
        hours.forEach((t, i) => { if (t.startsWith(date)) list.push(num(sun[i])); });
        return list.length ? list : null;
    };
    return {
        timezone: json.timezone || null,
        timezone_abbreviation: json.timezone_abbreviation || null,
        // the point of Open-Meteo's grid the forecast is for
        grid: { latitude: num(json.latitude), longitude: num(json.longitude), elevation_m: num(json.elevation) },
        current: {
            time: c.time || null,
            temperature_c: num(c.temperature_2m), feels_like_c: num(c.apparent_temperature),
            humidity_pct: num(c.relative_humidity_2m), cloud_cover_pct: num(c.cloud_cover),
            weather_code: num(c.weather_code), is_day: c.is_day == null ? null : c.is_day === 1,
            wind_kmh: num(c.wind_speed_10m), gust_kmh: num(c.wind_gusts_10m), wind_from_deg: num(c.wind_direction_10m),
            precipitation_mm: num(c.precipitation),
            irradiance_wm2: num(c.shortwave_radiation),
        },
        low_24h_c: low24,
        freeze: freezeState(num(c.temperature_2m), low24, threshold),
        freeze_threshold_c: threshold,
        days: d.time.map((date, i) => {
            const hourly = sunOn(date);
            const known = hourly ? hourly.filter(v => v != null) : [];
            const mj = at(d.shortwave_radiation_sum, i);
            return {
            date,
            weather_code: at(d.weather_code, i),
            high_c: at(d.temperature_2m_max, i), low_c: at(d.temperature_2m_min, i),
            precipitation_mm: at(d.precipitation_sum, i), precipitation_chance_pct: at(d.precipitation_probability_max, i),
            snow_cm: at(d.snowfall_sum, i),
            wind_max_kmh: at(d.wind_speed_10m_max, i), gust_max_kmh: at(d.wind_gusts_10m_max, i),
            // what a solar panel cares about: the day's sunlight as hours of full sun
            peak_sun_hours: mj == null ? null : tenth(mj / 3.6),
            irradiance_kwh_m2: mj == null ? null : Math.round(mj / 3.6 * 100) / 100,
            irradiance_peak_wm2: known.length ? Math.max(...known) : null,
            irradiance_hourly_wm2: hourly,
            sunshine_hours: at(d.sunshine_duration, i) == null ? null : tenth(at(d.sunshine_duration, i) / 3600),
            sunrise: d.sunrise?.[i] || null, sunset: d.sunset?.[i] || null,
            };
        }),
    };
}

// The forecast for a position: { ...readForecast, fetched_at }, or null when there is none to show
export async function fetchSiteForecast(latitude, longitude) {
    const lat = Number(latitude), lon = Number(longitude);
    if (latitude == null || longitude == null || !Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const key = `${lat.toFixed(2)},${lon.toFixed(2)}`;
    const cached = forecastCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < FORECAST_TTL) return { ...cached.data, fetched_at: cached.fetchedAt };
    if (!forecastInFlight.has(key)) {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`
            + `&current=temperature_2m,apparent_temperature,relative_humidity_2m,cloud_cover,weather_code,is_day,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation,shortwave_radiation`
            + `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,snowfall_sum,wind_speed_10m_max,wind_gusts_10m_max,shortwave_radiation_sum,sunshine_duration,sunrise,sunset`
            + `&hourly=temperature_2m,shortwave_radiation&timezone=auto&forecast_days=7`;
        const request = (async () => {
            const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
            if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
            const data = readForecast(await res.json());
            if (!data) throw new Error('Open-Meteo sent no weather');
            forecastCache.set(key, { data, fetchedAt: Date.now() });
            return { ...data, fetched_at: Date.now() };
        })().finally(() => forecastInFlight.delete(key));
        forecastInFlight.set(key, request);
    }
    try {
        return await forecastInFlight.get(key);
    } catch {
        // Open-Meteo is not answering: the last reading, if it is recent enough to still mean something
        return cached && Date.now() - cached.fetchedAt < FORECAST_KEEP ? { ...cached.data, fetched_at: cached.fetchedAt, stale: true } : null;
    }
}
