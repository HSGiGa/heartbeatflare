// Pure certificate policy: thresholds, status, scheduling, backoff, staleness, renewal hysteresis.
import { describe, expect, it } from 'vitest';
import {
	CERT_POLICY,
	DAY,
	HOUR,
	MINUTE,
	adaptiveThresholds,
	certificateStatus,
	effectiveThresholds,
	isStale,
	nextCheckAfterFailure,
	nextCheckAfterSuccess,
	reconcileObservation,
	severityFor,
	staleAfterMs,
	validValidity,
} from '../src/cert-policy';

const NOW = Date.parse('2026-12-01T00:00:00Z');

describe('adaptive thresholds', () => {
	it.each([
		[90 * DAY, 7 * DAY, 24 * HOUR],
		[64 * DAY, 7 * DAY, 24 * HOUR],
		[45 * DAY, 6.75 * DAY, 24 * HOUR],
		[30 * DAY, 4.5 * DAY, 21.6 * HOUR],
		[14 * DAY, 2.1 * DAY, 10.08 * HOUR],
		[6 * DAY, 24 * HOUR, 6 * HOUR],
	])('lifetime %d ms → warning %d, critical %d', (lifetime, warning, critical) => {
		const t = adaptiveThresholds(lifetime);
		expect(t.warningMs).toBeCloseTo(warning, 0);
		expect(t.criticalMs).toBeCloseTo(critical, 0);
	});

	it('explicit rules are literal; the other severity stays adaptive', () => {
		expect(effectiveThresholds(90 * DAY, { warningDays: 21 })).toEqual({ warningMs: 21 * DAY, criticalMs: DAY });
		// Explicit critical above the adaptive warning: warning is clamped up so a warning phase exists.
		expect(effectiveThresholds(6 * DAY, { criticalDays: 2 })).toEqual({ warningMs: 2 * DAY, criticalMs: 2 * DAY });
	});
});

describe('certificate status', () => {
	const t = adaptiveThresholds(90 * DAY);
	const nb = NOW - 30 * DAY;
	it('uses exact timestamps at every boundary', () => {
		expect(certificateStatus(NOW, nb, NOW + 7 * DAY, t)).toBe('VALID'); // remaining == warning → not below
		expect(certificateStatus(NOW, nb, NOW + 7 * DAY - 1, t)).toBe('WARNING');
		expect(certificateStatus(NOW, nb, NOW + DAY, t)).toBe('WARNING');
		expect(certificateStatus(NOW, nb, NOW + DAY - 1, t)).toBe('CRITICAL');
		expect(certificateStatus(NOW, nb, NOW + 1, t)).toBe('CRITICAL');
		expect(certificateStatus(NOW, nb, NOW, t)).toBe('EXPIRED');
		expect(certificateStatus(NOW, NOW + 1, NOW + 90 * DAY, t)).toBe('NOT_YET_VALID');
	});

	it('certificates shorter than 24h / 6h start in WARNING / CRITICAL', () => {
		const lifetime12h = 12 * HOUR;
		expect(certificateStatus(NOW, NOW, NOW + lifetime12h, adaptiveThresholds(lifetime12h))).toBe('WARNING');
		const lifetime5h = 5 * HOUR;
		expect(certificateStatus(NOW, NOW, NOW + lifetime5h, adaptiveThresholds(lifetime5h))).toBe('CRITICAL');
	});

	it('invalid validity periods are UNKNOWN', () => {
		expect(validValidity(NaN, NOW)).toBe(false);
		expect(validValidity(NOW, NOW)).toBe(false);
		expect(certificateStatus(NOW, NOW + DAY, NOW, t)).toBe('UNKNOWN');
	});

	it('maps status to alert severity', () => {
		expect(severityFor('VALID')).toBeNull();
		expect(severityFor('WARNING')).toBe('warning');
		expect(severityFor('CRITICAL')).toBe('critical');
		expect(severityFor('EXPIRED')).toBe('critical');
		expect(severityFor('UNKNOWN')).toBeNull();
	});
});

describe('next check after success', () => {
	const noJitter = () => 0;
	const nb = NOW - 30 * DAY;
	const t90 = adaptiveThresholds(90 * DAY);

	it('12h for a healthy long-lived certificate', () => {
		expect(nextCheckAfterSuccess(NOW, nb, nb + 90 * DAY, t90, 'VALID', noJitter) - NOW).toBe(12 * HOUR);
	});

	it('6h within 14 days of expiry, 1h in WARNING, 15m in CRITICAL', () => {
		expect(nextCheckAfterSuccess(NOW, nb, NOW + 10 * DAY, t90, 'VALID', noJitter) - NOW).toBe(6 * HOUR);
		expect(nextCheckAfterSuccess(NOW, nb, NOW + 5 * DAY, t90, 'WARNING', noJitter) - NOW).toBe(HOUR);
		expect(nextCheckAfterSuccess(NOW, nb, NOW + 12 * HOUR, t90, 'CRITICAL', noJitter) - NOW).toBe(15 * MINUTE);
	});

	it('1h for short-lived certificates', () => {
		const t6 = adaptiveThresholds(6 * DAY);
		expect(nextCheckAfterSuccess(NOW, NOW - DAY, NOW + 5 * DAY, t6, 'VALID', noJitter) - NOW).toBe(HOUR);
	});

	it('never schedules past the next status boundary', () => {
		// Warning boundary 30 min away: the 6h interval is clamped to the first instant past it…
		const notAfter = NOW + 7 * DAY + 30 * MINUTE;
		const next = nextCheckAfterSuccess(NOW, nb, notAfter, t90, 'VALID', noJitter);
		expect(next).toBe(notAfter - 7 * DAY + 1);
		// …where the status has actually changed.
		expect(certificateStatus(next, nb, notAfter, t90)).toBe('WARNING');
		expect(certificateStatus(next - 1, nb, notAfter, t90)).toBe('VALID');
	});

	it('a check exactly on a boundary schedules past it, not hours later', () => {
		const notAfter = NOW + 7 * DAY; // remaining == warning → still VALID now
		expect(nextCheckAfterSuccess(NOW, nb, notAfter, t90, 'VALID', noJitter)).toBe(NOW + 1);
	});

	it('jitter only pulls the check earlier, by at most 10%', () => {
		const max = nextCheckAfterSuccess(NOW, nb, nb + 90 * DAY, t90, 'VALID', () => 0);
		const min = nextCheckAfterSuccess(NOW, nb, nb + 90 * DAY, t90, 'VALID', () => 1);
		expect(max - NOW).toBe(12 * HOUR);
		expect(min - NOW).toBeCloseTo(12 * HOUR * 0.9, 0);
	});
});

describe('backoff and staleness', () => {
	it('follows the backoff sequence, capped by status', () => {
		const steps = [1, 2, 3, 4, 5, 6, 7].map((n) => nextCheckAfterFailure(NOW, n, 'VALID') - NOW);
		expect(steps).toEqual([5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 4 * HOUR, 4 * HOUR]);
		expect(nextCheckAfterFailure(NOW, 6, 'WARNING') - NOW).toBe(HOUR);
		expect(nextCheckAfterFailure(NOW, 6, 'CRITICAL') - NOW).toBe(15 * MINUTE);
		expect(nextCheckAfterFailure(NOW, 6, 'EXPIRED') - NOW).toBe(15 * MINUTE);
		expect(nextCheckAfterFailure(NOW, 6, 'UNKNOWN') - NOW).toBe(4 * HOUR);
	});

	it('stale thresholds depend on status and lifetime', () => {
		expect(staleAfterMs('VALID', 90 * DAY)).toBe(24 * HOUR);
		expect(staleAfterMs('VALID', 6 * DAY)).toBe(3 * HOUR);
		expect(staleAfterMs('WARNING', 90 * DAY)).toBe(3 * HOUR);
		expect(staleAfterMs('CRITICAL', 90 * DAY)).toBe(HOUR);
		expect(staleAfterMs('EXPIRED', null)).toBe(HOUR);
		expect(staleAfterMs('UNKNOWN', null)).toBe(24 * HOUR);
	});

	it('counts from the last success, or from monitoring start when never observed', () => {
		expect(isStale(NOW, NOW - 23 * HOUR, NOW - 30 * DAY, 'VALID', 90 * DAY)).toBe(false);
		expect(isStale(NOW, NOW - 25 * HOUR, NOW - 30 * DAY, 'VALID', 90 * DAY)).toBe(true);
		expect(isStale(NOW, null, NOW - 2 * HOUR, 'UNKNOWN', null)).toBe(false);
		expect(isStale(NOW, null, NOW - 25 * HOUR, 'UNKNOWN', null)).toBe(true);
	});
});

describe('renewal hysteresis', () => {
	const A = { fingerprint: 'a', notAfter: NOW + 5 * DAY }; // old, expiring
	const B = { fingerprint: 'b', notAfter: NOW + 90 * DAY }; // renewed

	it('confirms the first observation and refreshes the same certificate', () => {
		expect(reconcileObservation(null, null, A)).toEqual({ confirm: true, pending: null });
		expect(reconcileObservation(A, { ...B, count: 1 }, A)).toEqual({ confirm: true, pending: null });
	});

	it(`needs ${CERT_POLICY.renewalConfirmations} consecutive sightings before a newer certificate replaces the old`, () => {
		const first = reconcileObservation(A, null, B);
		expect(first).toEqual({ confirm: false, pending: { ...B, count: 1 } });
		expect(reconcileObservation(A, first.pending, B)).toEqual({ confirm: true, pending: null });
	});

	it('alternating backends keep the worse certificate confirmed', () => {
		let pending = reconcileObservation(A, null, B).pending; // B seen once
		pending = reconcileObservation(A, pending, A).pending; // A again → reset
		expect(pending).toBeNull();
		expect(reconcileObservation(A, pending, B)).toEqual({ confirm: false, pending: { ...B, count: 1 } });
	});

	it('a worse (earlier-expiring) certificate is confirmed immediately', () => {
		expect(reconcileObservation(B, null, A)).toEqual({ confirm: true, pending: null });
	});
});
