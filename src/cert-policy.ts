// Certificate policy: pure functions that turn an observed certificate into a status, alert
// thresholds, the next check time, staleness and renewal confirmation. No I/O — cert-monitor.ts
// applies the results to D1, incidents and notifications. All times are epoch milliseconds and
// comparisons use exact timestamps, never rounded days.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export type CertificateStatus = 'UNKNOWN' | 'VALID' | 'WARNING' | 'CRITICAL' | 'EXPIRED' | 'NOT_YET_VALID';
export type ProbeStatus = 'UNKNOWN' | 'OK' | 'ERROR' | 'STALE';

/** Central tuning knobs for certificate checks. */
export const CERT_POLICY = {
	/** Maximum adaptive thresholds (the pre-1.4 defaults). */
	maxWarning: 7 * DAY,
	maxCritical: DAY,
	minWarning: DAY,
	minCritical: 6 * HOUR,
	warningFraction: 0.15,
	criticalFraction: 0.03,
	/** Check intervals; the shortest applicable one wins. */
	interval: {
		normal: 12 * HOUR,
		nearExpiry: 6 * HOUR, // remaining validity ≤ nearExpiryWindow
		shortLived: HOUR, // certificate lifetime ≤ shortLivedLifetime
		warning: HOUR,
		critical: 15 * MINUTE, // CRITICAL and EXPIRED
		notYetValid: HOUR,
	},
	nearExpiryWindow: 14 * DAY,
	shortLivedLifetime: 14 * DAY,
	/** Checks are pulled earlier (never later) by up to this fraction of the interval. */
	jitterFraction: 0.1,
	/** Retry delays after consecutive probe failures. */
	backoff: [5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR],
	backoffCap: { relaxed: 4 * HOUR, warning: HOUR, critical: 15 * MINUTE },
	/** Time without a successful observation before the data counts as stale. */
	staleAfter: { normal: 24 * HOUR, shortLived: 3 * HOUR, warning: 3 * HOUR, critical: HOUR },
	/** Successive identical observations needed before a newer certificate replaces the confirmed one. */
	renewalConfirmations: 2,
} as const;

export interface Thresholds {
	/** WARNING when remaining validity < warningMs. */
	warningMs: number;
	/** CRITICAL when remaining validity < criticalMs. */
	criticalMs: number;
}

/**
 * Adaptive default thresholds: 15% / 3% of the certificate lifetime, bounded to [24h, 7d] and
 * [6h, 1d]. A 90-day certificate gets 7d / 24h; a 6-day one 24h / 6h. For certificates shorter
 * than 24h (or 6h) the bounds put them into WARNING (or CRITICAL) from issuance — intentionally.
 */
export function adaptiveThresholds(lifetimeMs: number): Thresholds {
	const p = CERT_POLICY;
	return {
		warningMs: Math.min(p.maxWarning, Math.max(p.minWarning, lifetimeMs * p.warningFraction)),
		criticalMs: Math.min(p.maxCritical, Math.max(p.minCritical, lifetimeMs * p.criticalFraction)),
	};
}

/**
 * Effective thresholds: an explicitly configured `ssl_expiry < N` rule of a severity is used
 * literally (N days); the other severity falls back to its adaptive default, with warning clamped
 * to be at least the critical threshold.
 */
export function effectiveThresholds(lifetimeMs: number, explicit: { warningDays?: number; criticalDays?: number }): Thresholds {
	const adaptive = adaptiveThresholds(lifetimeMs);
	const warningMs = explicit.warningDays !== undefined ? explicit.warningDays * DAY : adaptive.warningMs;
	const criticalMs = explicit.criticalDays !== undefined ? explicit.criticalDays * DAY : adaptive.criticalMs;
	// An explicit critical above the adaptive warning would leave no warning phase: warning starts no
	// later than critical. (Both explicit with warning ≤ critical is rejected at import.)
	return { warningMs: Math.max(warningMs, criticalMs), criticalMs };
}

/** Validity window sanity check: both dates parse and notAfter is after notBefore. */
export function validValidity(notBefore: number, notAfter: number): boolean {
	return Number.isFinite(notBefore) && Number.isFinite(notAfter) && notAfter > notBefore;
}

/** Status at `now`. Critical is checked before warning, so the highest breached severity wins. */
export function certificateStatus(now: number, notBefore: number, notAfter: number, t: Thresholds): CertificateStatus {
	if (!validValidity(notBefore, notAfter)) return 'UNKNOWN';
	if (now < notBefore) return 'NOT_YET_VALID';
	const remaining = notAfter - now;
	if (remaining <= 0) return 'EXPIRED';
	if (remaining < t.criticalMs) return 'CRITICAL';
	if (remaining < t.warningMs) return 'WARNING';
	return 'VALID';
}

/** Alert severity a status calls for (null = none). */
export function severityFor(status: CertificateStatus): 'warning' | 'critical' | null {
	if (status === 'WARNING') return 'warning';
	if (status === 'CRITICAL' || status === 'EXPIRED') return 'critical';
	return null;
}

/**
 * Next check after a successful observation: the shortest applicable interval, pulled earlier by up
 * to `jitterFraction` (spreads checks), and never later than the next status boundary (notBefore,
 * warning, critical, expiry) so a transition is observed when it happens.
 */
export function nextCheckAfterSuccess(
	now: number,
	notBefore: number,
	notAfter: number,
	t: Thresholds,
	status: CertificateStatus,
	random: () => number = Math.random,
): number {
	const p = CERT_POLICY;
	const lifetime = notAfter - notBefore;
	const remaining = notAfter - now;
	const candidates: number[] = [p.interval.normal];
	if (remaining <= p.nearExpiryWindow) candidates.push(p.interval.nearExpiry);
	if (lifetime <= p.shortLivedLifetime) candidates.push(p.interval.shortLived);
	if (status === 'WARNING') candidates.push(p.interval.warning);
	if (status === 'CRITICAL' || status === 'EXPIRED') candidates.push(p.interval.critical);
	if (status === 'NOT_YET_VALID') candidates.push(p.interval.notYetValid);
	const interval = Math.min(...candidates);
	const jittered = now + interval * (1 - p.jitterFraction * clamp01(random()));
	// Warning/critical use strict `remaining < threshold`, so the status changes 1 ms after
	// notAfter − threshold; notBefore and expiry are inclusive.
	const boundaries = [notBefore, notAfter - t.warningMs + 1, notAfter - t.criticalMs + 1, notAfter].filter((b) => b > now);
	return Math.min(jittered, ...boundaries);
}

/** Next attempt after `consecutiveErrors` (≥ 1) failures, capped by how urgent the last known status is. */
export function nextCheckAfterFailure(now: number, consecutiveErrors: number, status: CertificateStatus): number {
	const p = CERT_POLICY;
	const step = p.backoff[Math.min(Math.max(consecutiveErrors, 1), p.backoff.length) - 1]!;
	return now + Math.min(step, backoffCap(status));
}

function backoffCap(status: CertificateStatus): number {
	if (status === 'CRITICAL' || status === 'EXPIRED') return CERT_POLICY.backoffCap.critical;
	if (status === 'WARNING') return CERT_POLICY.backoffCap.warning;
	return CERT_POLICY.backoffCap.relaxed;
}

/** Maximum age of the last successful observation before the certificate data counts as stale. */
export function staleAfterMs(status: CertificateStatus, lifetimeMs: number | null): number {
	const p = CERT_POLICY.staleAfter;
	if (status === 'CRITICAL' || status === 'EXPIRED') return p.critical;
	if (status === 'WARNING') return p.warning;
	if (lifetimeMs !== null && lifetimeMs <= CERT_POLICY.shortLivedLifetime) return p.shortLived;
	return p.normal;
}

/** Stale when no success within the threshold, counted from the last success or, if none, from when monitoring started. */
export function isStale(now: number, lastSuccessAt: number | null, monitoringSince: number, status: CertificateStatus, lifetimeMs: number | null): boolean {
	return now - (lastSuccessAt ?? monitoringSince) > staleAfterMs(status, lifetimeMs);
}

export interface CertRef {
	fingerprint: string;
	notAfter: number;
}

export interface PendingRef extends CertRef {
	count: number;
}

/**
 * Renewal confirmation (hysteresis). Returns whether the observation becomes the confirmed
 * certificate and the new pending state.
 *   - nothing confirmed yet → confirm;
 *   - same certificate as confirmed → confirm (refresh) and drop any pending one;
 *   - a different certificate that expires no later than the confirmed one → confirm at once
 *     (fail-safe: alerting must never wait);
 *   - a different, later-expiring certificate → pending until seen `renewalConfirmations` times in a
 *     row. Seeing the confirmed certificate again resets it, so backends serving different
 *     certificates keep the worse one confirmed — one of them really serves it.
 */
export function reconcileObservation(
	confirmed: CertRef | null,
	pending: PendingRef | null,
	observed: CertRef,
): { confirm: boolean; pending: PendingRef | null } {
	if (!confirmed || observed.fingerprint === confirmed.fingerprint || observed.notAfter <= confirmed.notAfter) {
		return { confirm: true, pending: null };
	}
	const count = pending?.fingerprint === observed.fingerprint ? pending.count + 1 : 1;
	if (count >= CERT_POLICY.renewalConfirmations) return { confirm: true, pending: null };
	return { confirm: false, pending: { ...observed, count } };
}

function clamp01(x: number): number {
	return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}
