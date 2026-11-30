import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { apiPost } from '../../api/vrm'
import { useToast } from '../ToastProvider'
import { Card, Badge, Empty, AllClear, Loading, Icon, Chips } from '../../ui'
import { fmtMoney, fmtDate, plural } from '../../ui/format'
import RichText from '../RichText'

// Billing only: which Odoo subscription pays for which trailer. OMNI suggests, a person
// confirms. Confirming puts Odoo's customer, price and billing cycle on the trailer's rental.

const CYCLE = { calendar_month: 'month', '28_day': '28 days', month: '28-day month', day: 'day', week: 'week' }
const price = (rate, cycle) => (rate != null ? `${fmtMoney(rate)} / ${CYCLE[cycle] || cycle || 'month'}` : null)
const CONF = { high: ['ok', 'Good match'], medium: ['warn', 'Likely'], low: ['off', 'Guess'] }
const UNCLEAR = {
    quantity: 'Its quantity doesn’t divide into whole trailers, so check how many it really covers.',
    plan: 'OMNI can’t bill this plan’s period, so it can’t be applied.',
    price: 'It has no price, so it can’t be applied.',
}
const RENTAL = { reserved: 'reserved', delivered: 'delivered, not billing yet', billing: 'billing', called_off: 'called off', awaiting_pickup: 'awaiting pickup' }

function nowLine(t) {
    if (!t.now) return 'No rental in OMNI: confirming creates one, billing from the subscription’s start date'
    const p = t.now.pricing_source === 'rate_card' ? `${price(t.now.rate, t.now.cycle)} (OMNI default)` : t.now.pricing_source === 'manual' ? `${price(t.now.rate, t.now.cycle)} (entered by hand)` : price(t.now.rate, t.now.cycle)
    return [`Rental ${RENTAL[t.now.status] || t.now.status}`, p, t.now.customer || 'no customer'].filter(Boolean).join(' · ')
}

export default function LinksPanel({ review, canApply, onChanged }) {
    const toast = useToast()
    const [busy, setBusy] = useState(false)
    const [picked, setPicked] = useState({})        // trailer_id -> line_id chosen by hand
    const [filter, setFilter] = useState('todo')
    const [advice, setAdvice] = useState({})          // customer_id -> text | 'loading'

    const groups = review?.groups || []
    const s = review?.summary
    const todo = useMemo(() => groups.filter(g => g.trailers.some(t => !t.link) || g.unused > 0), [groups])
    if (!review) return <Card><Loading /></Card>

    const post = async (path, body, okMessage) => {
        setBusy(true)
        try {
            const r = await apiPost(path, body)
            await onChanged()
            if (r.failed?.length) toast.error(`${r.done.length} applied, ${r.failed.length} not: ${r.failed[0].unit || ''} ${r.failed[0].message}`)
            else toast.success(typeof okMessage === 'function' ? okMessage(r) : okMessage)
            return r
        } catch (err) { toast.error(err.message) } finally { setBusy(false) }
    }
    const investigate = async (g) => {
        setAdvice(a => ({ ...a, [g.customer_id]: 'loading' }))
        try {
            const r = await apiPost('/odoo/links/investigate', { customer_id: g.customer_id })
            setAdvice(a => ({ ...a, [g.customer_id]: r.advice }))
        } catch (err) { toast.error(err.message); setAdvice(a => ({ ...a, [g.customer_id]: undefined })) }
    }
    const choice = (t) => picked[t.trailer_id] ?? t.suggestion?.line_id ?? null
    const confirm = (items) => post('/odoo/links/confirm', { items }, r => `${plural(r.done.length, 'rental')} now on Odoo’s price${r.done.some(d => d.created) ? ` (${r.done.filter(d => d.created).length} created)` : ''}`)
    const highItems = groups.flatMap(g => (g.in_omni ? g.trailers : []).filter(t => !t.link && t.suggestion?.confidence === 'high' && picked[t.trailer_id] == null).map(t => ({ trailer_id: t.trailer_id, line_id: t.suggestion.line_id })))

    const shown = filter === 'todo' ? todo : filter === 'done' ? groups.filter(g => g.trailers.some(t => t.link)) : groups
    const subOf = (g, lineId) => g.subs.find(x => x.line_id === lineId)

    return (
        <div className="stack">
            <Card title="Subscriptions and rentals">
                <div style={{ fontSize: 14 }}>
                    Odoo has {plural(s.subscriptions, 'live rental subscription')} paying for {plural(s.slots, 'trailer')}.
                    {' '}{s.confirmed} of {plural(s.trailers, 'leased trailer')} {s.confirmed === 1 ? 'is' : 'are'} tied to {s.confirmed === 1 ? 'its' : 'their'} subscription.
                </div>
                <div className="faint" style={{ fontSize: 12.5, marginTop: 8 }}>
                    Odoo doesn’t record which trailers a subscription covers, so OMNI suggests a match from the customer, the job name and each trailer’s location. Confirming puts Odoo’s customer, price and billing cycle on the trailer’s rental. No rental is ever ended from here.
                </div>
                {(s.unpaid > 0 || s.unused > 0) && (
                    <div className="callout warn" style={{ marginTop: 12 }}>
                        <div>
                            {s.unpaid > 0 && <div><b>{plural(s.unpaid, 'leased trailer')}</b> {s.unpaid === 1 ? 'has' : 'have'} no subscription to go on: possibly not being billed.</div>}
                            {s.unused > 0 && <div><b>{plural(s.unused, 'paid slot')}</b> {s.unused === 1 ? 'has' : 'have'} no trailer: a subscription for more trailers than Odoo shows leased to that customer.</div>}
                        </div>
                    </div>
                )}
                {canApply && highItems.length > 0 && (
                    <div className="btn-row" style={{ marginTop: 14 }}>
                        <button className="btn primary sm" disabled={busy} onClick={() => confirm(highItems)}>{busy ? 'Applying…' : `Confirm ${plural(highItems.length, 'good match', 'good matches')}`}</button>
                    </div>
                )}
            </Card>

            {review.problems.length > 0 && (
                <Card title="Changed in Odoo since it was confirmed" meta={review.problems.length} flush>
                    <div className="list">
                        {review.problems.map((p, i) => (
                            <div key={i} className="list-row">
                                <div className="main">
                                    <div className="title">{p.unit || p.order_name}
                                        <Badge tone={p.type === 'ended' ? 'crit' : 'warn'}>{p.type === 'ended' ? 'Subscription ended' : p.type === 'price_changed' ? 'Price changed' : 'More trailers than paid for'}</Badge>
                                    </div>
                                    <div className="desc">
                                        {p.type === 'ended' && `${p.order_name || 'Its subscription'} is no longer live in Odoo, but the rental is still open here. Stop billing it if the job has ended.`}
                                        {p.type === 'price_changed' && `${p.order_name}: ${price(p.from.rate, p.from.cycle)} is now ${price(p.to.rate, p.to.cycle)} in Odoo. Accepting re-prices the rental, including past months.`}
                                        {p.type === 'over_quantity' && `${p.order_name} pays for ${p.slots} but ${p.linked} trailers are tied to it.`}
                                    </div>
                                </div>
                                {canApply && p.type === 'price_changed' && <button className="btn sm" disabled={busy} onClick={() => post('/odoo/links/accept-price', { trailer_id: p.trailer_id }, 'Price updated')}>Use new price</button>}
                                {p.type === 'ended' && p.rental_id && <Link className="btn sm" to="/rentals">Open rentals</Link>}
                            </div>
                        ))}
                    </div>
                </Card>
            )}

            <div>
                <div className="toolbar">
                    <Chips value={filter} onChange={setFilter} options={[
                        { key: 'todo', label: 'To settle', count: todo.length },
                        { key: 'done', label: 'Confirmed', count: groups.filter(g => g.trailers.some(t => t.link)).length },
                        { key: 'all', label: 'All customers', count: groups.length },
                    ]} />
                </div>
                {shown.length === 0 ? (
                    <Card>{filter === 'todo' ? <AllClear>Every leased trailer is tied to its subscription.</AllClear> : <Empty compact>None.</Empty>}</Card>
                ) : (
                    <div className="stack">
                        {shown.map(g => (
                            <Card key={g.customer_id} title={g.customer_name} flush
                                meta={`${plural(g.trailers.length, 'trailer')} · ${plural(g.subs.reduce((n, x) => n + x.slots, 0), 'paid slot')}`}
                                actions={<>
                                    {!g.in_omni && g.subs.length > 0 && <Badge tone="warn">Not in OMNI yet</Badge>}
                                    {canApply && (g.unpaid > 0 || g.unused > 0 || g.trailers.some(t => !t.link && t.suggestion?.confidence !== 'high')) && (
                                        <button className="btn ghost sm" disabled={advice[g.customer_id] === 'loading'} onClick={() => investigate(g)}><Icon name="sparkle" />{advice[g.customer_id] === 'loading' ? 'Looking…' : 'Investigate'}</button>
                                    )}
                                </>}>
                                {!g.in_omni && g.subs.length > 0 && (
                                    <div className="muted" style={{ padding: '10px 18px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                                        Bring this customer in first, on the Customers and sites view.
                                    </div>
                                )}
                                {g.related?.length > 0 && (
                                    <div className="callout warn" style={{ margin: '12px 18px 0', fontSize: 13 }}>
                                        <div>Probably the same company under another Odoo name: {g.related.map(r => `${r.customer_name} (${r.unused ? `${plural(r.unused, 'paid slot')} with no trailer` : `${plural(r.unpaid, 'trailer')} with no subscription`})`).join('; ')}. Put the trailer and the subscription under one customer in Odoo and they will match here.</div>
                                    </div>
                                )}
                                {typeof advice[g.customer_id] === 'string' && advice[g.customer_id] !== 'loading' && (
                                    <div style={{ margin: '12px 18px 0', padding: '12px 14px', borderRadius: 8, background: 'var(--surface-2)' }}>
                                        <div className="faint" style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: 6 }}>Suggested by OMNI · check before acting</div>
                                        <RichText text={advice[g.customer_id]} />
                                    </div>
                                )}
                                <div style={{ padding: '12px 18px', borderBottom: '1px solid var(--border)', display: 'grid', gap: 6 }}>
                                    {g.subs.length === 0 && <div className="muted" style={{ fontSize: 13 }}>No live rental subscription in Odoo for this customer.</div>}
                                    {g.subs.map(x => (
                                        <div key={x.line_id} style={{ fontSize: 13 }}>
                                            <b>{x.name}</b> · {price(x.rate, x.cycle) || 'no price'} · {x.plan} · {x.used} of {x.slots} used
                                            {x.ref && <span className="muted"> · {x.ref}</span>}
                                            {x.unclear && <div className="faint" style={{ fontSize: 12.5 }}>{UNCLEAR[x.unclear]}</div>}
                                        </div>
                                    ))}
                                </div>
                                <div className="list">
                                    {g.trailers.map(t => {
                                        const lineId = choice(t)
                                        const sub = lineId != null ? subOf(g, lineId) : null
                                        const conf = t.suggestion && picked[t.trailer_id] == null ? CONF[t.suggestion.confidence] : null
                                        const linked = t.link?.status === 'confirmed'
                                        return (
                                            <div key={t.trailer_id} className="list-row" style={{ alignItems: 'flex-start' }}>
                                                <div className="main">
                                                    <div className="title">
                                                        <Link to={t.site_id != null ? `/trailer/${t.site_id}?tab=rental` : '/rentals'} className="link">{t.unit}</Link>
                                                        {linked && <Badge tone="ok" dot>{t.link.odoo_order_name}</Badge>}
                                                        {t.link?.status === 'no_subscription' && <Badge tone="plain">No subscription</Badge>}
                                                        {!t.link && conf && <Badge tone={conf[0]}>{conf[1]}</Badge>}
                                                        {!t.link && !t.suggestion && <Badge tone="crit">No subscription found</Badge>}
                                                    </div>
                                                    <div className="desc" style={{ overflowWrap: 'anywhere' }}>{[t.odoo_location, t.site?.name].filter(Boolean).join(' · ') || 'No location'}</div>
                                                    <div className="faint" style={{ fontSize: 12.5, marginTop: 2, overflowWrap: 'anywhere' }}>{nowLine(t)}</div>
                                                    {!t.link && sub && (
                                                        <div style={{ fontSize: 13, marginTop: 4 }}>
                                                            <Icon name="chevron" size={12} /> {sub.name}: {price(sub.rate, sub.cycle)}
                                                            {t.now?.backfilled && sub.start_date && <span className="muted"> · billing start becomes {fmtDate(sub.start_date)}</span>}
                                                        </div>
                                                    )}
                                                </div>
                                                {canApply && !linked && g.in_omni && g.subs.length > 0 && (
                                                    <div style={{ display: 'grid', gap: 6, justifyItems: 'end', flexShrink: 0 }}>
                                                        {g.subs.length > 1 && (
                                                            <select className="select" style={{ maxWidth: 190 }} value={lineId ?? ''} aria-label={`Subscription for ${t.unit}`}
                                                                onChange={e => setPicked(p => ({ ...p, [t.trailer_id]: e.target.value ? Number(e.target.value) : null }))}>
                                                                <option value="">Choose…</option>
                                                                {g.subs.map(x => <option key={x.line_id} value={x.line_id}>{x.name}{x.ref ? ` · ${x.ref.slice(0, 22)}` : ''}</option>)}
                                                            </select>
                                                        )}
                                                        <div className="btn-row">
                                                            <button className="btn primary sm" disabled={busy || !sub} onClick={() => confirm([{ trailer_id: t.trailer_id, line_id: lineId }])}>Confirm</button>
                                                            {t.link?.status !== 'no_subscription' && <button className="btn ghost sm" disabled={busy} onClick={() => post('/odoo/links/none', { trailer_id: t.trailer_id }, 'Marked as having no subscription')}>None</button>}
                                                        </div>
                                                    </div>
                                                )}
                                                {canApply && (linked || t.link?.status === 'no_subscription') && (
                                                    <button className="btn ghost sm" disabled={busy} onClick={() => {
                                                        if (!linked || confirm_(`Take ${t.unit} off ${t.link.odoo_order_name}? Its rental goes back to OMNI’s own pricing.`)) post('/odoo/links/unlink', { trailer_id: t.trailer_id }, linked ? 'Unlinked' : 'Cleared')
                                                    }}>{linked ? 'Unlink' : 'Undo'}</button>
                                                )}
                                            </div>
                                        )
                                    })}
                                    {g.trailers.length === 0 && <Empty compact>Odoo shows no trailer leased to this customer.</Empty>}
                                </div>
                            </Card>
                        ))}
                    </div>
                )}
            </div>
        </div>
    )
}

// window.confirm, named so it doesn't shadow the confirm() helper above
const confirm_ = (message) => window.confirm(message)
