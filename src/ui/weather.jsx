// Weather in words and pictures, from the weather codes Open-Meteo sends (WMO codes)

const WMO = [
    [0, 'Clear'], [1, 'Mostly clear'], [2, 'Partly cloudy'], [3, 'Overcast'], [48, 'Fog'], [55, 'Drizzle'],
    [57, 'Freezing drizzle'], [65, 'Rain'], [67, 'Freezing rain'], [77, 'Snow'], [82, 'Showers'], [86, 'Snow showers'], [99, 'Thunderstorms'],
]
export function weatherWord(code) {
    if (code == null) return null
    const hit = WMO.find(([max]) => code <= max)
    return hit ? hit[1] : null
}

// Which picture a code gets
export function weatherKind(code, isDay = true) {
    if (code == null) return null
    if (code <= 1) return isDay === false ? 'night' : 'clear'
    if (code === 2) return isDay === false ? 'night-cloud' : 'partly'
    if (code === 3) return 'cloud'
    if (code <= 48) return 'fog'
    if (code <= 67) return 'rain'
    if (code <= 77) return 'snow'
    if (code <= 82) return 'rain'
    if (code <= 86) return 'snow'
    return 'storm'
}

const CLOUD = 'M7 18a4 4 0 0 1-.6-7.96A5.5 5.5 0 0 1 17.1 9.2 4.4 4.4 0 0 1 17.4 18H7z'
const CLOUD_HIGH = 'M7 14a3.6 3.6 0 0 1-.5-7.16A5 5 0 0 1 16.2 5.9 4 4 0 0 1 16.5 14H7z'
const SUN_RAYS = 'M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4'
const MOON = 'M20 14.5A8 8 0 0 1 9.5 4a7 7 0 1 0 10.5 10.5z'

export function WeatherGlyph({ code, isDay = true, size = 24, title }) {
    const kind = weatherKind(code, isDay)
    if (!kind) return <span style={{ display: 'inline-block', width: size, height: size }} />
    const sun = 'var(--warn)'
    return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
            role="img" aria-label={title || weatherWord(code) || 'Weather'} style={{ flex: 'none' }}>
            {kind === 'clear' && <g stroke={sun}><circle cx="12" cy="12" r="4" /><path d={SUN_RAYS} /></g>}
            {kind === 'night' && <path d={MOON} />}
            {kind === 'partly' && <>
                <g stroke={sun}><circle cx="8" cy="8" r="3" /><path d="M8 2.2v1.5M2.2 8h1.5M3.9 3.9l1 1M12.1 3.9l-1 1" /></g>
                <path d="M9 19a3.5 3.5 0 0 1-.5-6.96A4.8 4.8 0 0 1 17.8 11.2 3.9 3.9 0 0 1 18 19H9z" />
            </>}
            {kind === 'night-cloud' && <>
                <path d="M13.5 3.2a4.5 4.5 0 0 0 5.6 5.6 4.5 4.5 0 0 1-2 1" />
                <path d="M8 19a3.5 3.5 0 0 1-.5-6.96A4.8 4.8 0 0 1 16.8 11.2 3.9 3.9 0 0 1 17 19H8z" />
            </>}
            {kind === 'cloud' && <path d={CLOUD} />}
            {kind === 'fog' && <><path d={CLOUD_HIGH} /><path d="M5 17.5h14M7 21h10" /></>}
            {kind === 'rain' && <><path d={CLOUD_HIGH} /><path d="M8.5 17l-1 3.5M12.5 17l-1 3.5M16.5 17l-1 3.5" stroke="var(--info)" /></>}
            {kind === 'snow' && <><path d={CLOUD_HIGH} /><path d="M8 17.5v.01M12 17.5v.01M16 17.5v.01M10 21v.01M14 21v.01" stroke="var(--info)" strokeWidth="2.2" /></>}
            {kind === 'storm' && <><path d={CLOUD_HIGH} /><path d="M12.5 14.5l-2.5 4h3.5l-2 3.5" stroke={sun} /></>}
        </svg>
    )
}
