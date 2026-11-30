import { useEffect, useState } from 'react'
import { fetchBoardTrailers, fetchBoardSites } from '../api/vrm'
import { buildRefMatcher } from '../ui/richText'

// The fleet's names (trailers, sites) and where each one's page is, so text that
// mentions them can link to them. Loaded once and shared; refreshed every few minutes.
const TTL = 5 * 60 * 1000
let cache = null   // { at, promise }

function load() {
    if (!cache || Date.now() - cache.at > TTL) {
        const promise = Promise.all([fetchBoardTrailers(), fetchBoardSites()])
            .then(([t, s]) => buildRefMatcher({ trailers: t.trailers || [], sites: s.sites || [] }))
            .catch(() => { cache = null; return null })
        cache = { at: Date.now(), promise }
    }
    return cache.promise
}

// Returns find(text) once the names are loaded, null until then (text simply shows unlinked)
export function useFleetRefs(enabled = true) {
    const [find, setFind] = useState(null)
    useEffect(() => {
        if (!enabled) return
        let alive = true
        load().then(f => { if (alive && f) setFind(() => f) })
        return () => { alive = false }
    }, [enabled])
    return enabled ? find : null
}
