import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useApiPolling } from '../../hooks/useApiPolling'
import { apiGet, apiPost, apiDelete, createJobSite } from '../../api/vrm'
import { useToast } from '../ToastProvider'
import { Card, Badge, Dot, Field, Modal, Loading, Empty, Icon } from '../../ui'
import { HEALTH, fmtAgo, plural } from '../../ui/format'

// A site is a job somebody is paying for: it carries live Odoo rental subscriptions.
// People make sites and place trailers; OMNI does neither by itself.

const SURE = { confirmed: 'its confirmed subscription', high: 'likely', medium: 'likely', low: 'a guess' }

// Is somebody paying for this site, and for how many trailers?
export function SubscriptionBadge({ subscription, trailers }) {
    if (!subscription) return null
    if (subscription.state === 'none') return <Badge tone="warn">No subscription</Badge>
    if (subscription.state === 'ended') return <Badge tone="crit">Subscription ended</Badge>
    const over = trailers > subscription.slots
    return (
        <span className={over ? '' : 'muted'} title={subscription.orders.map(o => `${o.order_name}${o.live ? '' : ' (ended)'}`).join(', ')}>
            {subscription.orders.filter(o => o.live).map(o => o.order_name).join(', ')}
            <span className="faint"> · pays for {subscription.slots}</span>
            {over && <> <Badge tone="warn">{trailers} on site</Badge></>}
        </span>
    )
}

// Trailers on no site. Each one is put somewhere by a person: on its site, or in the yard.
export function SiteUnknownCard({ sites, canEdit, onMoved }) {
    const toast = useToast()
    const fn = useCallback(() => apiGet('/trailers/unplaced'), [])
    const { data, loading, refetch } = useApiPolling(fn, 120000)
    const [busy, setBusy] = useState(null)
    const [pick, setPick] = useState({})
    const [showAll, setShowAll] = useState(false)
    const trailers = data?.trailers || []
    const targets = useMemo(() => (sites || []).filter(s => !s.archived).sort((a, b) => (b.is_hq - a.is_hq) || a.name.localeCompare(b.name, undefined, { numeric: true })), [sites])

    const move = async (t, siteId) => {
        setBusy(t.key)
        try {
            const r = await apiPost('/trailers/move', { key: t.key, job_site_id: Number(siteId) })
            toast.success(`${t.unit} is now on ${r.site?.name || 'its site'}${r.rental_moved ? '; its rental went with it' : ''}`)
            await Promise.all([refetch(), onMoved?.()])
        } catch (err) { toast.error(`Couldn't move ${t.unit}: ${err.message}`) }
        setBusy(null)
    }

    if (loading && !data) return null
    if (!trailers.length) return null
    const shown = showAll ? trailers : trailers.slice(0, 12)
    return (
        <Card title="Site Unknown" meta={plural(trailers.length, 'trailer')} flush
            foot="These trailers are on no site. Nothing places them automatically: put each on the site it is working, or in the yard. One that is on rent, or was last seen away from the yard, is still monitored.">
            <div className="list">
                {shown.map(t => (
                    <div key={t.key} className="list-row" style={{ alignItems: 'center' }}>
                        <Dot tone={HEALTH[t.health]?.tone || 'off'} />
                        <div className="main">
                            <div className="title">
                                {t.site_id != null ? <Link className="link" to={`/trailer/${t.site_id}`}>{t.unit}</Link> : t.unit}
                                {t.on_rent && <> <Badge tone="info">On rent</Badge></>}
                            </div>
                            <div className="desc">
                                {[t.customer, t.odoo_location && `Odoo: ${t.odoo_location}`].filter(Boolean).join(' · ') || 'Nothing in Odoo says where this is'}
                                {!t.online && t.last_seen ? ` · offline, last seen ${fmtAgo(t.last_seen)}` : ''}
                            </div>
                        </div>
                        {canEdit && (
                            <div className="side" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                {t.hint && (
                                    <button className="btn sm" disabled={busy === t.key} onClick={() => move(t, t.hint.site_id)} title={`${t.hint.order_name || ''}: ${SURE[t.hint.sure] || ''}`}>
                                        Put on {t.hint.site_name}{t.hint.sure === 'low' ? ' (a guess)' : ''}
                                    </button>
                                )}
                                <select className="select" style={{ width: 220 }} value={pick[t.key] || ''} disabled={busy === t.key}
                                    onChange={e => setPick(p => ({ ...p, [t.key]: e.target.value }))} aria-label={`Site for ${t.unit}`}>
                                    <option value="">Choose a site…</option>
                                    {targets.map(s => <option key={s.id} value={s.id}>{s.is_hq ? `${s.name} (yard)` : `${s.name}${s.customer ? ` — ${s.customer.name}` : ''}`}</option>)}
                                </select>
                                <button className="btn primary sm" disabled={!pick[t.key] || busy === t.key} onClick={() => move(t, pick[t.key])}>{busy === t.key ? 'Moving…' : 'Place'}</button>
                            </div>
                        )}
                    </div>
                ))}
            </div>
            {trailers.length > 12 && (
                <div style={{ padding: '10px 16px' }}>
                    <button className="btn sm ghost" onClick={() => setShowAll(v => !v)}>{showAll ? 'Show fewer' : `Show all ${trailers.length}`}</button>
                </div>
            )}
        </Card>
    )
}

// A new site, made from a live Odoo subscription that has no site yet.
// customerId: only that Odoo customer's subscriptions (from a customer's page).
export function NewSiteModal({ onClose, onCreated, partnerId = null }) {
    const toast = useToast()
    const [free, setFree] = useState(null)
    const [orderId, setOrderId] = useState('')
    const [name, setName] = useState('')
    const [address, setAddress] = useState('')
    const [saving, setSaving] = useState(false)
    useEffect(() => {
        apiGet('/site-subscriptions/free')
            .then(d => setFree((d.subscriptions || []).filter(o => partnerId == null || o.customer_id === partnerId)))
            .catch(() => setFree([]))
    }, [partnerId])
    const order = (free || []).find(o => String(o.order_id) === String(orderId))
    const choose = (id) => {
        setOrderId(id)
        const o = (free || []).find(x => String(x.order_id) === String(id))
        setName(o ? o.ref || `${o.customer_name} (${o.order_name})` : '')
        setAddress(o?.ship_text || '')
    }
    const save = async () => {
        setSaving(true)
        try {
            const r = await createJobSite({ odoo_order_id: Number(orderId), name: name.trim(), address: address.trim() || null })
            toast.success(`${r.job_site?.name || 'Site'} created`)
            onCreated?.(r.job_site)
        } catch (err) { toast.error(err.message) }
        setSaving(false)
    }
    return (
        <Modal title="New site" onClose={onClose}
            footer={free?.length ? <>
                <button className="btn ghost" onClick={onClose}>Cancel</button>
                <button className="btn primary" onClick={save} disabled={!orderId || !name.trim() || saving}>{saving ? 'Creating…' : 'Create site'}</button>
            </> : <button className="btn" onClick={onClose}>Close</button>}>
            {free == null ? <Loading /> : free.length === 0 ? (
                <div className="callout">
                    Every active rental subscription in Odoo already has a site. A site is made from a subscription, so create the subscription in Odoo first, then run an Odoo sync.
                </div>
            ) : (
                <div className="form">
                    <Field label="Odoo subscription">
                        <select className="select" value={orderId} onChange={e => choose(e.target.value)} autoFocus>
                            <option value="">Choose a subscription…</option>
                            {free.map(o => <option key={o.order_id} value={o.order_id}>{o.order_name} — {o.customer_name}{o.ref ? ` — ${o.ref}` : ''} ({plural(o.slots, 'trailer')})</option>)}
                        </select>
                    </Field>
                    <Field label="Site name">
                        <input className="input" value={name} onChange={e => setName(e.target.value)} placeholder="The Customer Reference on the subscription" />
                    </Field>
                    <Field label="Address (optional)">
                        <input className="input" value={address} onChange={e => setAddress(e.target.value)} placeholder="Street, city, state" />
                    </Field>
                    {order && <small className="faint">The site belongs to {order.customer_name}. The name comes from the subscription's Customer Reference{order.ref ? '' : ', which is empty in Odoo'}; change it here if you need to.</small>}
                </div>
            )}
        </Modal>
    )
}

// On a site's page: the subscriptions paying for it, and adding or taking one off
export function SubscriptionsCard({ siteId, trailers, canEdit }) {
    const toast = useToast()
    const fn = useCallback(() => apiGet('/board/sites'), [])
    const { data, refetch } = useApiPolling(fn, 120000)
    const [adding, setAdding] = useState(false)
    const [free, setFree] = useState(null)
    const [orderId, setOrderId] = useState('')
    const [busy, setBusy] = useState(false)
    const site = (data?.sites || []).find(s => s.id === siteId)
    const sub = site?.subscription
    if (!site || !sub) return null

    const open = async () => {
        setAdding(true); setOrderId('')
        try { setFree((await apiGet('/site-subscriptions/free')).subscriptions || []) } catch { setFree([]) }
    }
    const add = async () => {
        setBusy(true)
        try { await apiPost(`/job-sites/${siteId}/subscriptions`, { odoo_order_id: Number(orderId) }); toast.success('Subscription added'); setAdding(false); await refetch() }
        catch (err) { toast.error(err.message) }
        setBusy(false)
    }
    const remove = async (o) => {
        setBusy(true)
        try { await apiDelete(`/job-sites/${siteId}/subscriptions/${o.order_id}`); toast.success(`${o.order_name} taken off this site`); await refetch() }
        catch (err) { toast.error(err.message) }
        setBusy(false)
    }
    const live = sub.orders.filter(o => o.live)
    return (
        <Card title="Odoo subscription" meta={live.length ? `pays for ${plural(sub.slots, 'trailer')}` : null}
            actions={canEdit && <button className="btn sm" onClick={open}><Icon name="plus" />Add</button>}>
            {sub.state !== 'active' && (
                <div className="callout" style={{ marginBottom: sub.orders.length ? 12 : 0 }}>
                    <Icon name="alert" size={16} />
                    <span>{sub.state === 'ended'
                        ? 'The subscription for this site has ended in Odoo. If the job is over, move its trailers off; if it carries on under a new order, add that subscription here.'
                        : 'No Odoo subscription is on this site. Every site should have an active one: add it here.'}</span>
                </div>
            )}
            {sub.state === 'active' && trailers > sub.slots && (
                <div className="callout" style={{ marginBottom: 12 }}>
                    <Icon name="alert" size={16} />
                    <span>{plural(trailers, 'trailer')} on this site, but the subscription pays for {sub.slots}.</span>
                </div>
            )}
            {sub.orders.length > 0 && (
                <div className="list">
                    {sub.orders.map(o => (
                        <div key={o.order_id} className="list-row">
                            <Dot tone={o.live ? 'ok' : 'crit'} />
                            <div className="main">
                                <div className="title">{o.order_name} {!o.live && <Badge tone="crit">Ended in Odoo</Badge>}</div>
                                <div className="desc">{[o.ref, o.customer_name, o.plan, o.slots != null ? plural(o.slots, 'trailer') : null].filter(Boolean).join(' · ') || '—'}</div>
                            </div>
                            {canEdit && <button className="icon-btn" disabled={busy} onClick={() => remove(o)} title="Take off this site" aria-label={`Take ${o.order_name} off this site`}><Icon name="x" /></button>}
                        </div>
                    ))}
                </div>
            )}
            {adding && (
                <Modal title="Add a subscription to this site" onClose={() => setAdding(false)}
                    footer={free?.length ? <>
                        <button className="btn ghost" onClick={() => setAdding(false)}>Cancel</button>
                        <button className="btn primary" onClick={add} disabled={!orderId || busy}>{busy ? 'Adding…' : 'Add'}</button>
                    </> : <button className="btn" onClick={() => setAdding(false)}>Close</button>}>
                    {free == null ? <Loading /> : free.length === 0 ? (
                        <Empty compact title="No free subscriptions">Every active rental subscription in Odoo is already on a site.</Empty>
                    ) : (
                        <div className="form">
                            <Field label="Odoo subscription">
                                <select className="select" value={orderId} onChange={e => setOrderId(e.target.value)} autoFocus>
                                    <option value="">Choose a subscription…</option>
                                    {free.map(o => <option key={o.order_id} value={o.order_id}>{o.order_name} — {o.customer_name}{o.ref ? ` — ${o.ref}` : ''} ({plural(o.slots, 'trailer')})</option>)}
                                </select>
                            </Field>
                            <small className="faint">A subscription is on one site only. Use this when one job is billed on more than one order.</small>
                        </div>
                    )}
                </Modal>
            )}
        </Card>
    )
}
