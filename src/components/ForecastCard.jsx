import { useCallback } from 'react'
import { Link } from 'react-router-dom'
import { useApiPolling } from '../hooks/useApiPolling'
import { apiGet } from '../api/vrm'
import { Card, Dot } from '../ui'

// Trailers the forecast will run low over the next two days, before they become outages.
// Shown only when there are any.
export default function ForecastCard() {
    const fn = useCallback(() => apiGet('/forecast/watch'), [])
    const { data } = useApiPolling(fn, 15 * 60 * 1000)
    const list = data?.trailers || []
    if (!list.length) return null
    return (
        <Card title="Forecast: likely to run low" meta={list.length} flush
            foot={<span className="faint" style={{ fontSize: 12.5 }}>From each trailer’s own usage and the 2-day solar forecast at its position. {data.checked} checked{data.unknown ? `, ${data.unknown} without enough history` : ''}.</span>}>
            <div className="list">
                {list.slice(0, 8).map(t => (
                    <Link key={t.key} to={t.site_id != null ? `/trailer/${t.site_id}` : '/trailers'} className="list-row">
                        <Dot tone={t.level === 'critical' ? 'crit' : 'warn'} />
                        <div className="main">
                            <div className="title">{t.unit}</div>
                            <div className="desc">{t.soc_now}% now, about {t.soc_low}% by {t.low_day}</div>
                            <div className="faint" style={{ fontSize: 12.5, marginTop: 2, overflowWrap: 'anywhere' }}>{[t.reasons[0], t.site].filter(Boolean).join(' · ')}</div>
                        </div>
                    </Link>
                ))}
            </div>
        </Card>
    )
}
