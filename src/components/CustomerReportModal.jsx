import { useEffect, useState } from 'react'
import { apiGet } from '../api/vrm'
import { useToast } from './ToastProvider'
import { Modal, KV, Loading, Field } from '../ui'

// A monthly service summary for one customer: the figures, and a written summary to send.
// Nothing is sent from here; the text is copied into an email by a person.
const months = () => {
    const out = []
    const d = new Date()
    d.setDate(1)
    for (let i = 0; i < 6; i++) { out.push(d.toISOString().slice(0, 7)); d.setMonth(d.getMonth() - 1) }
    return out
}
const label = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const pct = (v) => (v == null ? '—' : `${Math.round(v)}%`)

export default function CustomerReportModal({ company, onClose }) {
    const toast = useToast()
    const options = months()
    const [month, setMonth] = useState(options[1])      // last month is the one that is finished
    const [report, setReport] = useState(null)
    const [error, setError] = useState(null)

    useEffect(() => {
        let alive = true
        setReport(null); setError(null)
        apiGet(`/companies/${company.id}/report?month=${month}`).then(r => { if (alive) setReport(r) }).catch(e => { if (alive) setError(e.message) })
        return () => { alive = false }
    }, [company.id, month])

    const d = report?.data
    const copy = async () => {
        try { await navigator.clipboard.writeText(report.narrative); toast.success('Copied') } catch { toast.error('Copy failed. Select the text and copy it by hand.') }
    }

    return (
        <Modal title={`Monthly summary: ${company.name}`} onClose={onClose} wide
            footer={<>
                <button className="btn ghost" onClick={onClose}>Close</button>
                {report?.narrative && <button className="btn primary" onClick={copy}>Copy summary</button>}
            </>}>
            <Field label="Month">
                <select className="select" value={month} onChange={e => setMonth(e.target.value)} style={{ maxWidth: 220 }}>
                    {options.map(m => <option key={m} value={m}>{label(m)}</option>)}
                </select>
            </Field>
            {error ? <div className="callout crit" style={{ marginTop: 14 }}>{error}</div> : !report ? <Loading label="Writing the summary…" /> : (
                <div style={{ display: 'grid', gap: 16, marginTop: 14 }}>
                    {report.narrative
                        ? <div style={{ whiteSpace: 'pre-wrap', fontSize: 14, lineHeight: 1.55 }}>{report.narrative}</div>
                        : <div className="callout">{report.error}</div>}
                    {d.trailers > 0 && (
                        <KV items={[
                            ['Trailers on rent', d.trailers],
                            ['Sites', d.sites.join(', ') || '—'],
                            d.coverage_pct != null && d.coverage_pct < 95 && ['Power data covers', `${d.coverage_pct}% of the month`],
                            ['Reporting time', pct(d.uptime_pct)],
                            ['Average battery', pct(d.avg_battery_pct)],
                            ['Lowest battery', pct(d.lowest_battery_pct)],
                            ['Solar produced', d.solar_kwh ? `${Math.round(d.solar_kwh)} kWh` : '—'],
                            ['Requests opened / resolved', `${d.requests_opened} / ${d.requests_resolved}`],
                            d.median_first_response_hours != null && ['Typical first response', d.median_first_response_hours < 1 ? 'under an hour' : `${Math.round(d.median_first_response_hours)} h`],
                            ['Service visits', d.service_visits.length],
                        ]} />
                    )}
                    <div className="faint" style={{ fontSize: 12.5 }}>Check the summary against the figures before sending. It is not sent from here.</div>
                </div>
            )}
        </Modal>
    )
}
