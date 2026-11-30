import { Link } from 'react-router-dom'
import { parseBlocks, tokenize } from '../ui/richText'
import { useFleetRefs } from '../hooks/useFleetRefs'
import { HEALTH } from '../ui/format'

// Text the assistant wrote, laid out (headings, lists, "Label: text" lines) with every trailer,
// site and request it names linked to its page. Staff screens only: the links need the fleet board.

function pieces(text, find, onNavigate) {
    return tokenize(text, find).map((p, i) => {
        let el = p.text
        if (p.ref) el = <Link key={i} to={p.ref.to} className="ref" title={p.ref.hint || undefined} onClick={onNavigate}>{p.text}</Link>
        else if (p.code) el = <code key={i}>{p.text}</code>
        return p.bold ? <b key={i}>{el}</b> : p.ref || p.code ? el : <span key={i}>{el}</span>
    })
}

// One run of text with its references linked and nothing else changed (line breaks are the parent's business)
export function RefText({ text, links = true, onNavigate }) {
    const find = useFleetRefs(links)
    return <>{pieces(text, find, onNavigate)}</>
}

// The mark beside a list item: the trailer's health when the item is about one trailer
function Mark({ lead, find, n }) {
    if (n != null) return <span className="mark">{n}.</span>
    const refs = lead && find ? find(lead) : []
    const one = refs.length === 1 && refs[0].kind === 'trailer' && refs[0].health ? refs[0] : null
    return <span className="mark">{one ? <span className={`dot ${HEALTH[one.health]?.tone || 'off'}`} title={HEALTH[one.health]?.label} /> : <span className="bullet" />}</span>
}

export default function RichText({ text, links = true, lead = false, onNavigate, className = '' }) {
    const find = useFleetRefs(links)
    const blocks = parseBlocks(text)
    const show = (t) => pieces(t, find, onNavigate)
    // Which health dots this text shows, so they can be explained underneath
    const shown = new Set()
    if (find) for (const b of blocks) if (b.type === 'list' && !b.ordered) for (const it of b.items) {
        const refs = it.lead ? find(it.lead) : []
        if (refs.length === 1 && refs[0].kind === 'trailer' && refs[0].health) shown.add(refs[0].health)
    }
    const legend = Object.keys(HEALTH).filter(h => shown.has(h))
    return (
        <div className={`rt ${className}`}>
            {blocks.map((b, i) => {
                if (b.type === 'heading') return <div key={i} className="rt-h">{show(b.text)}</div>
                if (b.type === 'field') return <div key={i} className="rt-field"><div className="rt-label">{b.label}</div><div>{show(b.text)}</div></div>
                if (b.type === 'list') {
                    return (
                        <ul key={i} className="rt-list">
                            {b.items.map((it, n) => (
                                <li key={n}>
                                    <Mark lead={it.lead} find={find} n={b.ordered ? n + 1 : null} />
                                    <div>
                                        {it.lead && <div className="rt-lead">{show(it.lead)}</div>}
                                        <div className={it.lead ? 'rt-desc' : undefined}>{show(it.text)}</div>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )
                }
                return <p key={i} className={`rt-p${lead && i === 0 ? ' lead' : ''}`}>{show(b.text)}</p>
            })}
            {legend.length > 0 && (
                <div className="rt-legend" aria-label="What the dots mean">
                    {legend.map(h => <span key={h}><span className={`dot ${HEALTH[h].tone}`} />{HEALTH[h].label}</span>)}
                    <span className="faint">OMNI’s status for each trailer</span>
                </div>
            )}
        </div>
    )
}
