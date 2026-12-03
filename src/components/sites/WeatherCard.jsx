import { useCallback } from 'react'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet } from '../../api/vrm'
import { Card, Empty, Loading, KV } from '../../ui'
import { fmtAgo, fmtTempF, cToF } from '../../ui/format'
import { WeatherGlyph, weatherWord } from '../../ui/weather'

// The weather at a site now and for the week ahead, from Open-Meteo for the site's pin.
// The API sends °C, km/h, mm and cm; the page shows °F, mph and inches.

const mph = (kmh) => (kmh == null ? null : Math.round(kmh * 0.621371))
const inches = (mm) => (mm == null ? null : mm / 25.4)
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW']
const compass = (deg) => (deg == null ? null : COMPASS[Math.round(deg / 22.5) % 16])
// Gusts from here up are worth a second look at a mast
const GUSTY_KMH = 56            // 35 mph

// "2026-12-03T07:29" (the site's own clock) -> "7:29 AM"
function clock(local) {
    const m = /T(\d{2}):(\d{2})/.exec(local || '')
    if (!m) return null
    const h = Number(m[1])
    return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`
}
// "2026-12-04" -> { day: 'Fri', date: 'Dec 4' }, read as a calendar date
function dayLabel(date) {
    const d = new Date(`${date}T12:00:00`)
    if (isNaN(d)) return { day: date, date: '' }
    return { day: d.toLocaleDateString('en-US', { weekday: 'short' }), date: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) }
}
const deg = (c) => (c == null ? '—' : `${Math.round(cToF(c)) || 0}°`)
function rainText(d) {
    const amount = inches(d.precipitation_mm)
    const parts = []
    if (d.precipitation_chance_pct != null) parts.push(`${Math.round(d.precipitation_chance_pct)}%`)
    if (amount != null && amount >= 0.01) parts.push(`${amount < 0.1 ? amount.toFixed(2) : amount.toFixed(1)} in`)
    return parts.join(' · ') || null
}

// The day's sun, hour by hour: a small curve, drawn to the same scale for every day of the week
function SunCurve({ hours, scale }) {
    if (!hours || !hours.length || !scale) return <div style={{ height: 22 }} />
    const w = 48, h = 22, step = w / (hours.length - 1 || 1)
    const y = (v) => h - 1 - Math.min(1, (v || 0) / scale) * (h - 3)
    const line = hours.map((v, i) => `${i ? 'L' : 'M'}${(i * step).toFixed(1)} ${y(v).toFixed(1)}`).join(' ')
    return (
        <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" width="100%" height={h} aria-hidden="true" style={{ display: 'block', margin: '2px 0 0' }}>
            <path d={`${line} L${w} ${h} L0 ${h} Z`} fill="var(--warn)" fillOpacity="0.22" stroke="none" />
            <path d={line} fill="none" stroke="var(--warn)" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
        </svg>
    )
}
const kwhM2 = (v) => (v == null ? null : `${v < 0.1 ? v.toFixed(2) : v.toFixed(1)} kWh/m²`)

function Day({ d, today, freezeAt, sunScale }) {
    const { day, date } = dayLabel(d.date)
    const freezing = d.low_c != null && d.low_c <= freezeAt
    const rain = rainText(d)
    const wet = (d.precipitation_chance_pct ?? 0) >= 40 || (d.precipitation_mm ?? 0) >= 1
    const snow = d.snow_cm != null && d.snow_cm >= 0.25 ? d.snow_cm / 2.54 : null
    const gusty = d.gust_max_kmh != null && d.gust_max_kmh >= GUSTY_KMH
    return (
        <div className={`wx-day ${today ? 'today' : ''}`}>
            <div className="wx-day-name">{today ? 'Today' : day}</div>
            <div className="faint" style={{ fontSize: 11.5 }}>{date}</div>
            <WeatherGlyph code={d.weather_code} size={28} />
            <div className="wx-word">{weatherWord(d.weather_code) || '—'}</div>
            <div className="wx-temps">
                <b>{deg(d.high_c)}</b>
                <span style={{ color: freezing ? 'var(--info)' : 'var(--text-3)' }} title={freezing ? 'At or below freezing' : undefined}>{deg(d.low_c)}</span>
            </div>
            <div className="wx-line" style={{ color: wet ? 'var(--info)' : 'var(--text-3)' }} title="Chance of rain or snow, and how much">
                {rain || '—'}
            </div>
            {snow != null && <div className="wx-line" style={{ color: 'var(--info)' }}>Snow {snow < 1 ? snow.toFixed(1) : Math.round(snow)} in</div>}
            <div className="wx-sun" title={d.irradiance_kwh_m2 != null
                ? `Solar irradiance on a flat surface: ${kwhM2(d.irradiance_kwh_m2)} for the day (${d.peak_sun_hours != null ? d.peak_sun_hours.toFixed(1) : '—'} peak sun hours)${d.irradiance_peak_wm2 != null ? `, peaking at ${Math.round(d.irradiance_peak_wm2)} W/m²` : ''}. This is what the panels have to work with.`
                : 'Solar irradiance'}>
                <SunCurve hours={d.irradiance_hourly_wm2} scale={sunScale} />
                <div className="wx-line" style={{ color: 'var(--text-2)' }}>{kwhM2(d.irradiance_kwh_m2) || '—'}</div>
                <div className="wx-line peak">{d.irradiance_peak_wm2 != null ? `peak ${Math.round(d.irradiance_peak_wm2)} W/m²` : '—'}</div>
            </div>
            <div className="wx-line" style={{ color: gusty ? 'var(--warn)' : 'var(--text-3)' }} title="Strongest wind and gust of the day">
                {gusty ? `Gusts ${mph(d.gust_max_kmh)} mph` : d.wind_max_kmh != null ? `Wind ${mph(d.wind_max_kmh)} mph` : '—'}
            </div>
        </div>
    )
}

export default function WeatherCard({ siteId }) {
    const fn = useCallback(() => apiGet(`/job-sites/${siteId}/weather`), [siteId])
    const { data, loading } = useApiPolling(fn, 15 * 60 * 1000)
    const w = data?.weather

    if (!w) {
        return (
            <Card title="Weather">
                {loading && !data ? <Loading /> : data?.reason === 'no_position' ? (
                    <Empty compact title="No position for this site">
                        Weather is looked up by where the site is. This site has no map pin and no trailer on it with a position. Giving the site an address in Edit site sets its pin.
                    </Empty>
                ) : (
                    <Empty compact title="Weather is not available right now">Open-Meteo did not answer. This card tries again by itself.</Empty>
                )}
            </Card>
        )
    }

    const c = w.current
    const tz = w.timezone_abbreviation || ''
    const today = w.days[0]
    const wind = c.wind_kmh != null
        ? `${mph(c.wind_kmh)} mph${compass(c.wind_from_deg) ? ` from ${compass(c.wind_from_deg)}` : ''}${c.gust_kmh != null && mph(c.gust_kmh) > mph(c.wind_kmh) ? `, gusts ${mph(c.gust_kmh)}` : ''}`
        : null
    // one scale for the week's sun curves, so a dull day looks dull beside a bright one
    const sunScale = Math.max(0, ...w.days.map(d => d.irradiance_peak_wm2 || 0))
    const where = data.at?.from === 'trailer' ? `${data.at.unit}'s position (this site has no map pin)` : "the site's map pin"
    return (
        <Card title="Weather" meta={c.time ? `as of ${clock(c.time)}${tz ? ` ${tz}` : ''}` : null}
            foot={<span>
                Forecast for {where}, in the site's own time{tz ? ` (${tz})` : ''}. Solar irradiance is the sun on a flat surface (global horizontal). Read {fmtAgo(w.fetched_at)}.
                {' '}Weather data by <a className="link" href="https://open-meteo.com/" target="_blank" rel="noopener noreferrer">Open-Meteo</a>.
            </span>}>
            {w.stale && <div className="callout warn" style={{ marginBottom: 14 }}>Open-Meteo is not answering. This is the last reading, from {fmtAgo(w.fetched_at)}.</div>}
            {w.freeze === 'now' && <div className="callout" style={{ marginBottom: 14, background: 'var(--info-soft)', borderColor: 'transparent' }}><b>Freezing now.</b>&nbsp;It is {fmtTempF(c.temperature_c)} at this site.</div>}
            {w.freeze === 'forecast' && <div className="callout" style={{ marginBottom: 14, background: 'var(--info-soft)', borderColor: 'transparent' }}><b>Freeze in the next 24 hours.</b>&nbsp;The low is {fmtTempF(w.low_24h_c)}.</div>}
            <div className="wx">
                <div className="wx-now">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                        <WeatherGlyph code={c.weather_code} isDay={c.is_day} size={46} />
                        <div>
                            <div style={{ fontSize: 34, fontWeight: 650, lineHeight: 1, letterSpacing: '-0.02em' }}>{fmtTempF(c.temperature_c)}</div>
                            <div style={{ fontSize: 13.5, marginTop: 5 }}>{weatherWord(c.weather_code) || '—'}{c.feels_like_c != null && <span className="muted"> · feels like {fmtTempF(c.feels_like_c)}</span>}</div>
                        </div>
                    </div>
                    <div style={{ marginTop: 14 }}>
                        <KV items={[
                            ['Wind', wind],
                            ['Humidity', c.humidity_pct != null ? `${Math.round(c.humidity_pct)}%` : null],
                            ['Cloud cover', c.cloud_cover_pct != null ? `${Math.round(c.cloud_cover_pct)}%` : null],
                            ['Solar irradiance', c.irradiance_wm2 != null ? `${Math.round(c.irradiance_wm2)} W/m²` : null],
                            ['Low, next 24 h', w.low_24h_c != null ? fmtTempF(w.low_24h_c) : null],
                            today?.sunrise && today?.sunset ? ['Sunrise · sunset', `${clock(today.sunrise)} · ${clock(today.sunset)}`] : null,
                        ]} />
                    </div>
                </div>
                <div className="wx-days" role="list" aria-label="Seven-day forecast">
                    {w.days.map((d, i) => <Day key={d.date} d={d} today={i === 0} freezeAt={w.freeze_threshold_c ?? 0} sunScale={sunScale} />)}
                </div>
            </div>
        </Card>
    )
}
