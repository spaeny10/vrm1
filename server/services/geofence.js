import {
    gpsCache, geofenceAlerts, snapshotCache, pepwaveCache, dbAvailable, trailerJobSiteMap,
} from '../state.js';
import { getJobSites, getTrailerAssignments } from '../db.js';
import { haversineMeters } from '../clustering.js';
import { sendGeofenceEmail, isEmailConfigured } from '../email.js';

export async function checkGeofences() {
    if (!dbAvailable) return;
    try {
        const jobSites = await getJobSites();
        const assignments = await getTrailerAssignments();

        for (const assignment of assignments) {
            const gps = gpsCache.get(assignment.site_id);
            if (!gps) continue;

            if (!assignment.job_site_id) {
                // Trailer is unassigned. Check if it's near any job site.
                let nearestSite = null;
                let minDistance = Infinity;
                for (const site of jobSites) {
                    if (!site.latitude || !site.longitude) continue;
                    const d = haversineMeters(gps.latitude, gps.longitude, site.latitude, site.longitude);
                    if (d < minDistance) {
                        minDistance = d;
                        nearestSite = site;
                    }
                }

                if (nearestSite && minDistance <= (nearestSite.geofence_radius_m || 500)) {
                    geofenceAlerts.set(assignment.site_id, {
                        breached: false,
                        unassigned_near_site: true,
                        distance_m: Math.round(minDistance),
                        lastAlertedAt: Date.now(),
                        site_name: assignment.site_name,
                        job_site_name: null,
                        suggested_site: { id: nearestSite.id, name: nearestSite.name, distance_m: Math.round(minDistance) }
                    });
                } else {
                    const existing = geofenceAlerts.get(assignment.site_id);
                    if (existing && existing.unassigned_near_site) {
                        geofenceAlerts.delete(assignment.site_id);
                    }
                }
                continue;
            }

            const jobSite = jobSites.find(js => js.id === assignment.job_site_id);
            if (!jobSite || !jobSite.latitude || !jobSite.longitude) continue;

            const distance = haversineMeters(gps.latitude, gps.longitude, jobSite.latitude, jobSite.longitude);
            const radius = jobSite.geofence_radius_m || 500;

            if (distance > radius) {
                // Find nearest other job site to suggest reassignment
                let nearestSite = null;
                let minDistance = Infinity;
                for (const otherSite of jobSites) {
                    if (otherSite.id === jobSite.id || !otherSite.latitude || !otherSite.longitude) continue;
                    const d = haversineMeters(gps.latitude, gps.longitude, otherSite.latitude, otherSite.longitude);
                    if (d < minDistance) {
                        minDistance = d;
                        nearestSite = otherSite;
                    }
                }

                let suggestedSite = null;
                if (nearestSite && minDistance <= 1000) {
                    suggestedSite = { id: nearestSite.id, name: nearestSite.name, distance_m: Math.round(minDistance) };
                }

                const existing = geofenceAlerts.get(assignment.site_id);
                const cooldown = 24 * 60 * 60 * 1000;
                if (!existing || Date.now() - existing.lastAlertedAt > cooldown) {
                    geofenceAlerts.set(assignment.site_id, {
                        breached: true,
                        distance_m: Math.round(distance),
                        lastAlertedAt: Date.now(),
                        site_name: assignment.site_name,
                        job_site_name: jobSite.name,
                        suggested_site: suggestedSite
                    });
                    if (isEmailConfigured()) {
                        sendGeofenceEmail({
                            site_name: assignment.site_name,
                            job_site_name: jobSite.name,
                            distance_m: Math.round(distance),
                            geofence_radius_m: radius,
                        }).catch(err => console.error('  Geofence email error:', err.message));
                    }
                }
            } else {
                const existing = geofenceAlerts.get(assignment.site_id);
                if (existing && !existing.unassigned_near_site) {
                    geofenceAlerts.delete(assignment.site_id);
                }
            }
        }
    } catch (err) {
        console.error('  Geofence check error:', err.message);
    }
}
