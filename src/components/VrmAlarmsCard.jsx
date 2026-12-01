import { Link } from 'react-router-dom'
import { Card, Dot } from '../ui'
import { fmtAgo } from '../ui/format'

// Alarms Victron's own VRM has raised and not cleared, across the fleet. They come from thresholds
// set in VRM and stand apart from OMNI's status. Shown only when there are any.
export default function VrmAlarmsCard({ rows = [] }) {
    const list = rows.filter(r => r.vrm_alarms?.length)
        .sort((a, b) => Math.min(...a.vrm_alarms.map(x => x.since || Infinity)) - Math.min(...b.vrm_alarms.map(x => x.since || Infinity)))
    if (!list.length) return null
    const onPercentage = list.some(r => r.vrm_alarms.some(a => a.on_bms_percentage))
    return (
        <Card title="Victron alarms" meta={list.length} flush
            foot={<span className="faint" style={{ fontSize: 12.5 }}>Raised by VRM from the thresholds set there, and not yet cleared.{onPercentage ? ' A “State of charge” alarm rests on the BMS’s own percentage, which OMNI doesn’t rely on.' : ''}</span>}>
            <div className="list">
                {list.slice(0, 10).map(r => (
                    <Link key={r.key} to={r.site_id != null ? `/trailer/${r.site_id}` : '/trailers'} className="list-row">
                        <Dot tone={r.vrm_alarms.every(a => a.on_bms_percentage) ? 'off' : 'warn'} />
                        <div className="main">
                            <div className="title">{r.unit}</div>
                            {r.vrm_alarms.map((a, i) => (
                                <div key={i} className="desc" style={{ overflowWrap: 'anywhere' }}>
                                    {a.what}{a.device ? <span className="faint"> · {a.device}</span> : null}{a.since ? <span className="faint"> · {fmtAgo(a.since)}</span> : null}
                                </div>
                            ))}
                            {r.site?.name && <div className="faint" style={{ fontSize: 12.5, marginTop: 2 }}>{r.site.name}</div>}
                        </div>
                    </Link>
                ))}
            </div>
        </Card>
    )
}
