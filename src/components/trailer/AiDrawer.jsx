import { useCallback, useEffect, useState } from 'react'
import { analyzeTrailer } from '../../api/vrm'
import { Drawer, Empty, Icon } from '../../ui'
import { fmtDateTime } from '../../ui/format'
import RichText from '../RichText'

// Runs the AI analysis for one trailer and shows the result in a drawer.
export default function AiDrawer({ siteId, unit, onClose }) {
    const [state, setState] = useState({ loading: true })

    const run = useCallback(() => {
        setState({ loading: true })
        analyzeTrailer(siteId)
            .then(r => setState({ result: r }))
            .catch(err => setState({ error: err.message, notConfigured: /not configured|501/i.test(err.message) }))
    }, [siteId])

    useEffect(() => { run() }, [run])

    return (
        <Drawer title="AI analysis" sub={unit} onClose={onClose}
            actions={!state.loading && !state.notConfigured && <button className="btn sm" onClick={run}><Icon name="refresh" />Run again</button>}>
            {state.loading ? (
                <Empty compact title="Analyzing…">Reviewing live readings, energy history, alarms and network data. This can take up to a minute.</Empty>
            ) : state.notConfigured ? (
                <Empty title="AI assistant not configured">AI analysis needs an Anthropic API key on the server. Ask an administrator to add one; every other part of this page works without it.</Empty>
            ) : state.error ? (
                <Empty title="Analysis failed">{state.error}</Empty>
            ) : (
                <div>
                    <div className="faint" style={{ fontSize: 12.5, marginBottom: 12 }}>Generated {fmtDateTime(state.result.generated_at)}</div>
                    <RichText text={state.result.analysis || ''} onNavigate={onClose} />
                </div>
            )}
        </Drawer>
    )
}

