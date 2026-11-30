import { Link } from 'react-router-dom'
import { Badge } from '../../ui'

// Beside a trailer on the alert lists: there is already a help desk request for this one,
// and who has it. `link` makes the badge open the request (for rows that aren't links themselves).
export default function RequestBadge({ request, link }) {
    if (!request) return null
    const who = request.assignee_name ? request.assignee_name.split(' ')[0] : 'unassigned'
    const badge = <Badge tone={request.assignee_name ? 'info' : 'warn'}>Request #{request.id} · {who}</Badge>
    if (!link) return <> {badge}</>
    return <> <Link to={`/helpdesk/${request.id}`} onClick={e => e.stopPropagation()} title="Open the request">{badge}</Link></>
}
