import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { MapContainer, TileLayer, CircleMarker } from 'react-leaflet'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet, apiPost, apiDelete } from '../../api/vrm'
import { useAuth } from '../AuthProvider'
import { useToast } from '../ToastProvider'
import { Card, Empty, Field, Icon, Modal } from '../../ui'
import { fmtAgo, fmtDateShort } from '../../ui/format'
import { cssVar } from '../../ui/chart'

// Where the trailer is: the position its router (Peplink, through InControl) last sent, the town
// it falls in, a small map, and a link out to a full one. When the router is not sending a position
// a person can enter one; it is marked as entered by hand and the router's next one replaces it.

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
    const { data, loading, refetch } = useApiPolling(fn, 5 * 60 * 1000)
    return { location: data?.location || null, loading, refetch }
}

// How current the position is, for the card's corner
function ageText(location) {
    if (location.source === 'manual') return 'entered by hand'
    if (location.live) return `GPS ${fmtAgo(location.fix_at)}`
    if (location.fix_at) return `last known, ${fmtAgo(location.fix_at)}`
    return 'last known position'
}

// Enter a position: type or paste it, look it up to see the town, then save
function SetPositionModal({ siteId, current, onClose, onSaved }) {
    const toast = useToast()
    const [text, setText] = useState(current || '')
    const [found, setFound] = useState(null)        // what the typed position is, once looked up
    const [error, setError] = useState(null)
    const [busy, setBusy] = useState(false)
    const send = async (check) => {
        setBusy(true); setError(null)
        try {
            const res = await apiPost(`/sites/${siteId}/position`, { coords: text, check })
            if (check) setFound(res)
            else { toast.success(`Position set${res.location?.label ? `: ${res.location.label}` : ''}`); onSaved() }
        } catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    return (
        <Modal title="Set position by hand" onClose={onClose}
            footer={<>
                <button className="btn ghost" onClick={onClose}>Cancel</button>
                {found
                    ? <button className="btn primary" onClick={() => send(false)} disabled={busy}>{busy ? 'Saving…' : 'Save position'}</button>
                    : <button className="btn primary" onClick={() => send(true)} disabled={busy || !text.trim()}>{busy ? 'Looking…' : 'Look up'}</button>}
            </>}>
            <div className="form">
                <Field label="Coordinates" hint="Latitude, then longitude. In Google Maps, right-click the spot and click the coordinates to copy them.">
                    <input className="input mono" value={text} autoFocus placeholder="37.67888, -97.02977"
                        onChange={e => { setText(e.target.value); setFound(null); setError(null) }}
                        onKeyDown={e => { if (e.key === 'Enter' && text.trim() && !busy) send(!found) }} />
                </Field>
                {error && <div className="callout crit">{error}</div>}
                {found && (
                    <div className="callout"><div>
                        <div style={{ fontWeight: 600 }}>{found.label || 'No town found for this spot'}</div>
                        {found.address && <div className="muted" style={{ fontSize: 13 }}>{found.address}</div>}
                        <div style={{ fontSize: 13, marginTop: 4 }}>
                            <span className="mono">{coordsText(found.latitude, found.longitude)}</span>
                            {' · '}<a className="link" href={mapsUrl(found.latitude, found.longitude)} target="_blank" rel="noopener noreferrer">Check on a map</a>
                        </div>
                    </div></div>
                )}
                <div className="faint" style={{ fontSize: 12.5 }}>
                    This is shown as entered by hand. When the trailer's router next sends a position of its own, that replaces it.
                </div>
            </div>
        </Modal>
    )
}

export default function LocationCard({ location, loading, siteId, onChanged }) {
    const toast = useToast()
    const theme = useTheme()
    const { user } = useAuth()
    const [setting, setSetting] = useState(false)
    const [removing, setRemoving] = useState(false)
    const has = location?.latitude != null && location?.longitude != null
    const canSet = !!location?.can_set && siteId != null && (user?.role === 'admin' || user?.role === 'technician')
    const modal = setting && (
        <SetPositionModal siteId={siteId} current={has && location.source === 'manual' ? coordsText(location.latitude, location.longitude) : ''}
            onClose={() => setSetting(false)} onSaved={() => { setSetting(false); onChanged?.() }} />
    )

    if (!has) {
        return (
            <Card title="Location">
                {loading && !location ? <div className="faint" style={{ fontSize: 13 }}>Finding the trailer…</div>
                    : (
                        <Empty compact title="No position yet">
                            This trailer's router has not sent a GPS position.
                            {canSet && <div style={{ marginTop: 10 }}><button className="btn sm" onClick={() => setSetting(true)}><Icon name="pin" />Set position by hand</button></div>}
                        </Empty>
                    )}
                {modal}
            </Card>
        )
    }

    const { latitude: lat, longitude: lng, site } = location
    const manual = location.source === 'manual'
    const text = coordsText(lat, lng)
    const copy = async () => {
        try { await navigator.clipboard.writeText(text); toast.success('Coordinates copied') } catch { toast.error('Copy failed: select the coordinates and copy them') }
    }
    const remove = async () => {
        setRemoving(true)
        try { await apiDelete(`/sites/${siteId}/position`); toast.success('Hand-entered position removed'); onChanged?.() }
        catch (err) { toast.error(err.message) } finally { setRemoving(false) }
    }
    const away = site && !site.is_hq && site.distance_km != null && site.distance_km > 1
    return (
        <Card title="Location" flush
            meta={ageText(location)}
            actions={<a className="btn sm" href={mapsUrl(lat, lng)} target="_blank" rel="noopener noreferrer"><Icon name="map" />Open map</a>}>
            {/* isolate: the map's own layers stay under dialogs */}
            <div style={{ height: 190, borderBottom: '1px solid var(--border)', isolation: 'isolate' }}>
                <MapContainer key={`${text}-${theme}`} center={[lat, lng]} zoom={14} maxZoom={16} scrollWheelZoom={false} attributionControl={false}
                    style={{ height: '100%', width: '100%', background: 'var(--surface-2)' }}>
                    <TileLayer url={TILES[theme].base} maxZoom={16} attribution={ATTRIBUTION} />
                    <TileLayer url={TILES[theme].labels} maxZoom={16} />
                    <CircleMarker center={[lat, lng]} radius={9} pathOptions={{ color: '#fff', weight: 2, fillColor: cssVar(manual ? '--warn' : '--accent') || '#4f8cff', fillOpacity: 1 }} />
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
                {manual ? (
                    <div style={{ fontSize: 12.5, color: 'var(--warn)' }}>
                        Entered by hand{location.set_by ? ` by ${location.set_by}` : ''}{location.fix_at ? ` on ${fmtDateShort(location.fix_at)}` : ''}, not from the router.
                        {location.router
                            ? <> The router last sent <a className="link" href={mapsUrl(location.router.latitude, location.router.longitude)} target="_blank" rel="noopener noreferrer">{coordsText(location.router.latitude, location.router.longitude)}</a>{location.router.fix_at ? ` ${fmtAgo(location.router.fix_at)}` : ''}.</>
                            : ' The router has never sent one.'}
                        {' '}Its next position replaces this.
                    </div>
                ) : !location.live && (
                    <div style={{ fontSize: 12.5, color: 'var(--text-3)' }}>
                        {location.router_online
                            ? (location.fix_at ? `The router is online but has not taken a new GPS position since ${fmtAgo(location.fix_at)}.` : 'The router is online. OMNI has not read its position since it restarted; this is the last one stored.')
                            : location.fix_at
                                ? `The router is offline. This is the last position it took, ${fmtAgo(location.fix_at)}.`
                                : 'The router is offline. This is the last position it sent.'}
                    </div>
                )}
                {canSet && (
                    <div className="btn-row" style={{ marginTop: 2 }}>
                        <button className="btn sm" onClick={() => setSetting(true)}><Icon name="pin" />{manual ? 'Change position' : 'Set position by hand'}</button>
                        {manual && <button className="btn sm ghost" onClick={remove} disabled={removing}>{removing ? 'Removing…' : 'Remove'}</button>}
                    </div>
                )}
                <div className="faint" style={{ fontSize: 12 }}>
                    <Link className="link" to="/map">Fleet map</Link>
                </div>
            </div>
            {modal}
        </Card>
    )
}
