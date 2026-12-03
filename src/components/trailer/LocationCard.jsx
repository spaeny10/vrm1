import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { MapContainer, TileLayer, CircleMarker } from 'react-leaflet'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet } from '../../api/vrm'
import { useToast } from '../ToastProvider'
import { Card, Empty, Icon } from '../../ui'
import { fmtAgo } from '../../ui/format'
import { cssVar } from '../../ui/chart'

// Where the trailer is: the position its router (Peplink, through InControl) last sent, the town
// it falls in, a small map, and a link out to a full one.

const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas'
const TILES = {
    dark: { base: `${ESRI}/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`, labels: `${ESRI}/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}` },
    light: { base: `${ESRI}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, labels: `${ESRI}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}` },
}
const ATTRIBUTION = 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors'

function useTheme() {
    const read = () => (document.documentElement.dataset.theme !== 'light' ? 'dark' : 'light')
    const [theme, setTheme] = useState(read)
    useEffect(() => {
        const obs = new MutationObserver(() => setTheme(read()))
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
        return () => obs.disconnect()
    }, [])
    return theme
}

export const coordsText = (lat, lng) => `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`
// A full map of the spot, in a new tab (Google Maps takes "lat,lng" as a search)
export const mapsUrl = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${Number(lat).toFixed(6)}%2C${Number(lng).toFixed(6)}`

export function useTrailerLocation(siteId) {
    const fn = useCallback(() => apiGet(`/sites/${siteId}/location`), [siteId])
    const { data, loading } = useApiPolling(fn, 5 * 60 * 1000)
    return { location: data?.location || null, loading }
}

export default function LocationCard({ location, loading }) {
    const toast = useToast()
    const theme = useTheme()
    const has = location?.latitude != null && location?.longitude != null

    if (!has) {
        return (
            <Card title="Location">
                {loading && !location ? <div className="faint" style={{ fontSize: 13 }}>Finding the trailer…</div>
                    : <Empty compact title="No position yet">This trailer's router has not sent a GPS position.</Empty>}
            </Card>
        )
    }

    const { latitude: lat, longitude: lng, site } = location
    const text = coordsText(lat, lng)
    const copy = async () => {
        try { await navigator.clipboard.writeText(text); toast.success('Coordinates copied') } catch { toast.error('Copy failed: select the coordinates and copy them') }
    }
    const away = site && !site.is_hq && site.distance_km != null && site.distance_km > 1
    return (
        <Card title="Location" flush
            meta={location.fix_at ? `GPS ${fmtAgo(location.fix_at)}` : 'last known position'}
            actions={<a className="btn sm" href={mapsUrl(lat, lng)} target="_blank" rel="noopener noreferrer"><Icon name="map" />Open map</a>}>
            <div style={{ height: 190, borderBottom: '1px solid var(--border)' }}>
                <MapContainer key={`${text}-${theme}`} center={[lat, lng]} zoom={14} maxZoom={16} scrollWheelZoom={false} attributionControl={false}
                    style={{ height: '100%', width: '100%', background: 'var(--surface-2)' }}>
                    <TileLayer url={TILES[theme].base} maxZoom={16} attribution={ATTRIBUTION} />
                    <TileLayer url={TILES[theme].labels} maxZoom={16} />
                    <CircleMarker center={[lat, lng]} radius={9} pathOptions={{ color: '#fff', weight: 2, fillColor: cssVar('--accent') || '#4f8cff', fillOpacity: 1 }} />
                </MapContainer>
            </div>
            <div style={{ padding: '14px 18px', display: 'grid', gap: 6 }}>
                <div style={{ fontSize: 15, fontWeight: 600 }}>{location.label || 'Place name not available'}</div>
                {location.address && <div className="muted" style={{ fontSize: 13 }}>{location.address}</div>}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="mono" style={{ fontSize: 13 }}>{text}</span>
                    <button className="btn sm ghost" onClick={copy} aria-label="Copy coordinates">Copy</button>
                </div>
                {site && site.distance_km != null && !site.is_hq && (
                    <div style={{ fontSize: 12.5, color: away ? 'var(--warn)' : 'var(--text-3)' }}>
                        {away
                            ? <>{site.distance_km} km from <Link className="link" to={`/site/${site.id}`}>{site.name}</Link>, the site it is placed on</>
                            : <>On site: <Link className="link" to={`/site/${site.id}`}>{site.name}</Link></>}
                    </div>
                )}
                <div className="faint" style={{ fontSize: 12 }}>
                    From the trailer's router.{location.fix_at ? '' : ' The router has not sent a position since OMNI last restarted; this is the last one stored.'}
                    {' '}<Link className="link" to="/map">Fleet map</Link>
                </div>
            </div>
        </Card>
    )
}
