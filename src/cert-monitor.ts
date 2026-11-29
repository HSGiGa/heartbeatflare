// Certificate monitoring (1.4.0). Runs on its own "*/5 * * * *" cron — a separate invocation with its
// own CPU budget, so it never competes with the per-minute availability tick. Each tick:
//   1. syncs certificate_state rows with the SSL-checked monitors (a changed endpoint resets its row);
//   2. claims up to MAX_CERT_PROBES_PER_TICK due monitors (claim = guarded UPDATE; overlapping
//      invocations can never probe or write the same monitor twice);
//   3. probes them concurrently with the native rustls/Wasm probe (cert-probe.ts) — after the first,
//      cold probe each extra one costs well under a millisecond of CPU;
//   4. applies the observation: renewal hysteresis, status, next check, expiry incidents and
//      notifications — every incident write is conditional on still holding the claim, in one atomic
//      D1 batch, and a notification is sent only when its incident write actually changed a row;
//   5. raises / clears a separate "certificate check stale" incident when no fresh observation exists.
// A failed probe never changes the certificate, never opens or resolves an expiry incident and never
// marks the monitor down. CERT_PROBE_MODE=off freezes everything (rollback switch).
import { certificateMetadata, probeCertificate, type CertProbeResult } from './cert-probe';
import {
	MINUTE,
	certificateStatus,
	effectiveThresholds,
	isStale,
	nextCheckAfterFailure,
	nextCheckAfterSuccess,
	reconcileObservation,
	severityFor,
	validValidity,
	type CertificateStatus,
	type ProbeStatus,
	type Thresholds,
} from './cert-policy';
import { log } from './log';
import type { NotificationMessage, SslEventDetails, SslEventType } from './types';

export const CERT_CRON = '*/5 * * * *';
export const MAX_CERT_PROBES_PER_TICK = 4;
const CLAIM_TTL_MS = 2 * MINUTE;
export const SSL_EXPIRY_CLASS = 'ssl_expiry';
export const SSL_PROBE_CLASS = 'ssl_probe';

export interface CertEndpoint {
	hostname: string;
	port: number;
}

/**
 * The TLS endpoint a monitor actually serves: https URLs keep their port (default 443); tcp targets
 * keep theirs. Plain http, dns and anything unparseable have no direct-TLS endpoint.
 */
export function certEndpoint(type: string, target: string | null): CertEndpoint | null {
	if (!target) return null;
	try {
		if (type === 'http') {
			const url = new URL(target);
			if (url.protocol !== 'https:') return null;
			return { hostname: stripBrackets(url.hostname), port: url.port ? Number(url.port) : 443 };
		}
		if (type === 'tcp') {
			const url = new URL(target.startsWith('tcp://') ? target : `tcp://${target}`);
			const port = Number(url.port);
			if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65_535) return null;
			return { hostname: stripBrackets(url.hostname), port };
		}
	} catch {
		return null;
	}
	return null;
}

function stripBrackets(host: string): string {
	return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

// Workers sockets cannot reach Cloudflare's own IP ranges; the runtime reports it with this text.
const CLOUDFLARE_PROXY_ERROR = /proxy request failed|cannot connect to the specified address/i;
const EDGE_HINT = 'host looks Cloudflare-proxied (Worker sockets cannot reach it); set `ssl: edge` on this monitor';

export interface CertRow {
	monitor_id: string;
	name: string;
	type: string;
	scrape_url: string | null;
	ssl_sni: string | null;
	// certificate_state (NULL hostname = no row yet)
	hostname: string | null;
	port: number | null;
	sni: string | null;
	not_before: string | null;
	not_after: string | null;
	issuer: string | null;
	subject: string | null;
	fingerprint_sha256: string | null;
	tls_version: string | null;
	hostname_matches: number | null;
	pending_fingerprint: string | null;
	pending_not_after: string | null;
	pending_count: number | null;
	certificate_status: CertificateStatus | null;
	probe_status: ProbeStatus | null;
	probe_error_kind: string | null;
	last_error: string | null;
	consecutive_errors: number | null;
	last_success_at: string | null;
	last_attempt_at: string | null;
	next_check_at: string | null;
	monitoring_since: string | null;
	claim_id: string | null;
	claimed_until: string | null;
}

interface SslRule {
	id: string;
	monitor_id: string;
	metric_name: string;
	threshold: number;
	severity: string;
}

interface OpenIncident {
	id: string;
	monitor_id: string;
	severity: string;
	reason: string | null;
	klass: string;
}

interface PendingNotification {
	/** Index of the batch statement whose meta.changes must be 1 for the notification to go out. */
	stmt: number;
	message: NotificationMessage;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);

export async function handleCertificateTick(env: Env, scheduledTime: number): Promise<void> {
	const mode = (env as unknown as Record<string, unknown>).CERT_PROBE_MODE;
	if (mode === 'off') {
		log('info', 'cert_probe.tick', { mode: 'off' });
		return;
	}
	const now = Date.now();
	const nowIso = iso(now);

	const [{ results: monitors }, { results: rules }, { results: openIncidents }, { results: maintenance }] = await Promise.all([
		env.DB.prepare(
			`SELECT m.id AS monitor_id, m.name, m.type, m.scrape_url, m.ssl_sni,
			        cs.hostname, cs.port, cs.sni, cs.not_before, cs.not_after, cs.issuer, cs.subject,
			        cs.fingerprint_sha256, cs.tls_version, cs.hostname_matches,
			        cs.pending_fingerprint, cs.pending_not_after, cs.pending_count,
			        cs.certificate_status, cs.probe_status, cs.probe_error_kind, cs.last_error, cs.consecutive_errors,
			        cs.last_success_at, cs.last_attempt_at, cs.next_check_at, cs.monitoring_since,
			        cs.claim_id, cs.claimed_until
			 FROM monitors m
			 LEFT JOIN certificate_state cs ON cs.monitor_id = m.id
			 WHERE m.enabled = 1 AND m.paused = 0 AND m.ssl_check = 1 AND m.ssl_edge_managed = 0
			   AND m.mode = 'external' AND m.type IN ('http', 'tcp')`,
		).all<CertRow>(),
		env.DB.prepare(
			`SELECT id, monitor_id, metric_name, threshold, severity FROM alert_rules
			 WHERE enabled = 1 AND metric_name = '${SSL_EXPIRY_CLASS}' AND condition = 'lt'`,
		).all<SslRule>(),
		env.DB.prepare(
			`SELECT i.id, i.monitor_id, i.severity, i.reason, ar.metric_name AS klass
			 FROM incidents i JOIN alert_rules ar ON ar.id = i.alert_rule_id
			 WHERE i.status = 'open' AND ar.metric_name IN ('${SSL_EXPIRY_CLASS}', '${SSL_PROBE_CLASS}')`,
		).all<OpenIncident>(),
		env.DB.prepare(
			`SELECT mwm.monitor_id FROM maintenance_windows mw
			 LEFT JOIN maintenance_window_monitors mwm ON mwm.window_id = mw.id
			 WHERE mw.enabled = 1 AND mw.starts_at <= ? AND mw.ends_at > ?`,
		).bind(nowIso, nowIso).all<{ monitor_id: string | null }>(),
	]);

	// Maintenance: like availability checks, no probing and no stale evaluation during a window.
	const globalMaintenance = maintenance.some((r) => r.monitor_id === null);
	const inMaintenance = new Set(maintenance.map((r) => r.monitor_id).filter((id): id is string => id !== null));

	// 1. Sync rows: create missing ones and reset any whose endpoint changed.
	// A reset is refused while another invocation holds a claim on the row (its probe is still in
	// flight); such a row sits this tick out and is synced on a later one.
	const candidates: Array<CertRow & { endpoint: CertEndpoint; sniName: string }> = [];
	const sync: D1PreparedStatement[] = [];
	const syncIndex = new Map<string, number>();
	for (const m of monitors) {
		const endpoint = certEndpoint(m.type, m.scrape_url);
		if (!endpoint) continue;
		const sniName = m.ssl_sni || endpoint.hostname;
		if (m.hostname !== endpoint.hostname || m.port !== endpoint.port || m.sni !== sniName) {
			syncIndex.set(m.monitor_id, sync.length);
			sync.push(resetRow(env, m.monitor_id, endpoint, sniName, nowIso, { hostname: m.hostname, port: m.port, sni: m.sni }));
			Object.assign(m, blankState(endpoint, sniName, nowIso));
		}
		candidates.push({ ...m, endpoint, sniName });
	}
	const synced = sync.length > 0 ? await env.DB.batch(sync) : [];
	const rows = candidates.filter((r) => {
		const i = syncIndex.get(r.monitor_id);
		return i === undefined || synced[i]?.meta.changes === 1;
	});

	const active = rows.filter((r) => !globalMaintenance && !inMaintenance.has(r.monitor_id));

	// 2. Claim due rows (claimable first, then limit).
	const due = active
		.filter((r) => (!r.next_check_at || ms(r.next_check_at) <= now) && (!r.claimed_until || ms(r.claimed_until) <= now))
		.sort((a, b) => (a.next_check_at ?? '').localeCompare(b.next_check_at ?? ''));
	const claimId = crypto.randomUUID();
	const claimedUntil = iso(now + CLAIM_TTL_MS);
	const claimed: typeof rows = [];
	for (const r of due.slice(0, MAX_CERT_PROBES_PER_TICK)) {
		const res = await env.DB.prepare(
			`UPDATE certificate_state SET claim_id = ?, claimed_until = ?
			 WHERE monitor_id = ? AND (next_check_at IS NULL OR next_check_at <= ?)
			   AND (claimed_until IS NULL OR claimed_until <= ?)
			   AND hostname = ? AND port = ? AND sni = ?`,
		).bind(claimId, claimedUntil, r.monitor_id, nowIso, nowIso, r.endpoint.hostname, r.endpoint.port, r.sniName).run();
		if (res.meta.changes === 1) claimed.push(r);
	}

	// 3. Probe concurrently.
	const results = await Promise.all(
		claimed.map(async (r) => ({ row: r, result: await probeCertificate({ hostname: r.endpoint.hostname, port: r.endpoint.port, sni: r.sniName }) })),
	);

	// 4. Apply each observation in its own atomic batch.
	const rulesByMonitor = groupBy(rules, (r) => r.monitor_id);
	const incidentsByMonitor = groupBy(openIncidents, (i) => i.monitor_id);
	for (const { row, result } of results) {
		const plan =
			result.ok
				? applySuccess(env, row, result, rulesByMonitor.get(row.monitor_id) ?? [], incidentsByMonitor.get(row.monitor_id) ?? [], claimId, Date.now())
				: applyFailure(env, row, result, incidentsByMonitor.get(row.monitor_id) ?? [], claimId, Date.now());
		await commit(env, plan);
	}

	// 5. Stale detection for rows not probed this tick.
	const probedIds = new Set(claimed.map((r) => r.monitor_id));
	for (const row of active) {
		if (probedIds.has(row.monitor_id)) continue;
		const plan = staleCheck(env, row, incidentsByMonitor.get(row.monitor_id) ?? [], now, null);
		if (plan) await commit(env, plan);
	}

	const oldestDue = due[0]?.next_check_at ? Math.round((now - ms(due[0].next_check_at)) / 1000) : due.length > 0 ? null : 0;
	log('info', 'cert_probe.tick', {
		scheduledTime,
		monitors: rows.length,
		due: due.length,
		claimed: claimed.length,
		backlog: Math.max(0, due.length - claimed.length),
		oldestDueAgeS: oldestDue,
		coldStart: results.some((r) => r.result.coldStart),
	});
}

interface Plan {
	statements: D1PreparedStatement[];
	notifications: PendingNotification[];
}

async function commit(env: Env, plan: Plan): Promise<void> {
	if (plan.statements.length === 0) return;
	const res = await env.DB.batch(plan.statements);
	for (const n of plan.notifications) {
		if (res[n.stmt]?.meta.changes === 1) {
			await (env.NOTIFICATION_QUEUE as Queue<NotificationMessage>).send(n.message);
		}
	}
}

function blankState(endpoint: CertEndpoint, sni: string, nowIso: string): Partial<CertRow> {
	return {
		hostname: endpoint.hostname,
		port: endpoint.port,
		sni,
		not_before: null,
		not_after: null,
		issuer: null,
		subject: null,
		fingerprint_sha256: null,
		tls_version: null,
		hostname_matches: null,
		pending_fingerprint: null,
		pending_not_after: null,
		pending_count: 0,
		certificate_status: 'UNKNOWN',
		probe_status: 'UNKNOWN',
		probe_error_kind: null,
		last_error: null,
		consecutive_errors: 0,
		last_success_at: null,
		last_attempt_at: null,
		next_check_at: null,
		monitoring_since: nowIso,
		claim_id: null,
		claimed_until: null,
	};
}

/**
 * Creates the row, or resets it when the monitor's endpoint (host, port, SNI) changed. The reset only
 * applies if the stored endpoint is still the one this invocation read and nobody holds a claim —
 * so a concurrent invocation that already reset (and maybe probed) the row is never undone.
 */
function resetRow(
	env: Env,
	monitorId: string,
	endpoint: CertEndpoint,
	sni: string,
	nowIso: string,
	seen: { hostname: string | null; port: number | null; sni: string | null },
): D1PreparedStatement {
	return env.DB.prepare(
		`INSERT INTO certificate_state (monitor_id, hostname, port, sni, monitoring_since)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(monitor_id) DO UPDATE SET
		   hostname = excluded.hostname, port = excluded.port, sni = excluded.sni,
		   not_before = NULL, not_after = NULL, issuer = NULL, subject = NULL, fingerprint_sha256 = NULL,
		   tls_version = NULL, hostname_matches = NULL,
		   pending_fingerprint = NULL, pending_not_after = NULL, pending_count = 0,
		   certificate_status = 'UNKNOWN', probe_status = 'UNKNOWN', probe_error_kind = NULL, last_error = NULL,
		   consecutive_errors = 0, last_success_at = NULL, last_attempt_at = NULL, next_check_at = NULL,
		   monitoring_since = excluded.monitoring_since, claim_id = NULL, claimed_until = NULL
		 WHERE (certificate_state.claimed_until IS NULL OR certificate_state.claimed_until <= excluded.monitoring_since)
		   AND certificate_state.hostname IS ? AND certificate_state.port IS ? AND certificate_state.sni IS ?`,
	).bind(monitorId, endpoint.hostname, endpoint.port, sni, nowIso, seen.hostname, seen.port, seen.sni);
}

/** Thresholds from the monitor's enabled ssl_expiry rules: explicit rules literal, defaults adaptive. */
export function thresholdsFor(monitorId: string, rules: SslRule[], lifetimeMs: number): { thresholds: Thresholds; ruleFor: (severity: 'warning' | 'critical') => SslRule | null } {
	const isDefault = (r: SslRule) => r.id === `${monitorId}-ssl-warn` || r.id === `${monitorId}-ssl-crit`;
	const explicit = rules.filter((r) => !isDefault(r));
	const maxThreshold = (list: SslRule[]) => (list.length ? Math.max(...list.map((r) => r.threshold)) : undefined);
	const explicitCritical = explicit.filter((r) => r.severity === 'critical');
	const explicitWarning = explicit.filter((r) => r.severity !== 'critical');
	const thresholds = effectiveThresholds(lifetimeMs, { warningDays: maxThreshold(explicitWarning), criticalDays: maxThreshold(explicitCritical) });
	const pick = (list: SslRule[]) => [...list].sort((a, b) => b.threshold - a.threshold)[0] ?? null;
	const ruleFor = (severity: 'warning' | 'critical'): SslRule | null => {
		const own = severity === 'critical' ? [...explicitCritical, ...rules.filter((r) => r.id === `${monitorId}-ssl-crit`)] : [...explicitWarning, ...rules.filter((r) => r.id === `${monitorId}-ssl-warn`)];
		// No rule for critical → fall back to the warning rule (still alerting, at critical severity).
		return pick(own) ?? (severity === 'critical' ? ruleFor('warning') : null);
	};
	return { thresholds, ruleFor };
}

const claimGuard = `EXISTS (SELECT 1 FROM certificate_state WHERE monitor_id = ? AND claim_id = ?)`;

function message(row: CertRow, incidentId: string, eventType: SslEventType, details: SslEventDetails, reason?: string): NotificationMessage {
	return { incidentId, monitorId: row.monitor_id, monitorName: row.name, eventType, count: 1, error: reason, details };
}

function endpointLabel(row: { endpoint: CertEndpoint }): string {
	return `${row.endpoint.hostname}:${row.endpoint.port}`;
}

function applySuccess(
	env: Env,
	row: CertRow & { endpoint: CertEndpoint; sniName: string },
	result: Extract<CertProbeResult, { ok: true }>,
	rules: SslRule[],
	incidents: OpenIncident[],
	claimId: string,
	now: number,
): Plan {
	let meta: ReturnType<typeof certificateMetadata>;
	try {
		meta = certificateMetadata(result.der, row.sniName);
	} catch (err) {
		return applyFailure(env, row, { ok: false, kind: 'handshake', error: `unparseable certificate: ${err instanceof Error ? err.message : String(err)}`, durationMs: result.durationMs, coldStart: result.coldStart }, incidents, claimId, now);
	}
	if (!validValidity(meta.notBefore, meta.notAfter)) {
		return applyFailure(env, row, { ok: false, kind: 'handshake', error: 'certificate has an invalid validity period', durationMs: result.durationMs, coldStart: result.coldStart }, incidents, claimId, now);
	}

	// Renewal hysteresis: decide whether the observed certificate becomes the confirmed one.
	const previous = row.fingerprint_sha256 && row.not_after ? { fingerprint: row.fingerprint_sha256, notAfter: ms(row.not_after) } : null;
	const pending =
		row.pending_fingerprint && row.pending_not_after ? { fingerprint: row.pending_fingerprint, notAfter: ms(row.pending_not_after), count: row.pending_count ?? 0 } : null;
	const decision = reconcileObservation(previous, pending, { fingerprint: meta.fingerprintSha256, notAfter: meta.notAfter });

	const confirmed = decision.confirm
		? {
				notBefore: meta.notBefore,
				notAfter: meta.notAfter,
				issuer: meta.issuer.replace(/\n/g, ', '),
				subject: meta.subject.replace(/\n/g, ', '),
				fingerprint: meta.fingerprintSha256,
				tlsVersion: result.tlsVersion,
				hostnameMatches: meta.hostnameMatches ? 1 : 0,
			}
		: {
				notBefore: ms(row.not_before),
				notAfter: ms(row.not_after),
				issuer: row.issuer ?? '',
				subject: row.subject ?? '',
				fingerprint: row.fingerprint_sha256!,
				tlsVersion: (row.tls_version as '1.2' | '1.3') ?? result.tlsVersion,
				hostnameMatches: row.hostname_matches ?? 0,
			};
	const renewed = decision.confirm && previous !== null && previous.fingerprint !== confirmed.fingerprint && confirmed.notAfter > previous.notAfter;

	const lifetime = confirmed.notAfter - confirmed.notBefore;
	const { thresholds, ruleFor } = thresholdsFor(row.monitor_id, rules, lifetime);
	const status = certificateStatus(now, confirmed.notBefore, confirmed.notAfter, thresholds);
	const nextCheck = nextCheckAfterSuccess(now, confirmed.notBefore, confirmed.notAfter, thresholds, status);

	const statements: D1PreparedStatement[] = [];
	const notifications: PendingNotification[] = [];
	const details: SslEventDetails = {
		endpoint: endpointLabel(row),
		notAfter: iso(confirmed.notAfter),
		issuer: shortIssuer(confirmed.issuer),
		remainingMs: confirmed.notAfter - now,
	};
	const nowIso = iso(now);

	// Expiry incident, driven only by the confirmed certificate.
	const open = incidents.find((i) => i.klass === SSL_EXPIRY_CLASS);
	const desired = severityFor(status);
	const reasonFor = (s: CertificateStatus) =>
		s === 'EXPIRED' ? `SSL certificate expired on ${iso(confirmed.notAfter)}` : `SSL certificate expires ${iso(confirmed.notAfter)}`;
	if (!desired && open) {
		statements.push(
			env.DB.prepare(`UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ? AND status = 'open' AND ${claimGuard}`).bind(
				nowIso,
				open.id,
				row.monitor_id,
				claimId,
			),
		);
		notifications.push({ stmt: statements.length - 1, message: message(row, open.id, 'ssl_renewed', { ...details, renewed }) });
	} else if (desired) {
		const rule = ruleFor(desired);
		const event: SslEventType = status === 'EXPIRED' ? 'ssl_expired' : desired === 'critical' ? 'ssl_critical' : 'ssl_expiring';
		if (rule && !open) {
			const id = crypto.randomUUID();
			statements.push(
				env.DB.prepare(
					`INSERT INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, last_notified_at, reason)
					 SELECT ?, ?, ?, 'open', ?, ?, ?, ?
					 WHERE NOT EXISTS (SELECT 1 FROM incidents i JOIN alert_rules ar ON ar.id = i.alert_rule_id
					                   WHERE i.monitor_id = ? AND i.status = 'open' AND ar.metric_name = '${SSL_EXPIRY_CLASS}')
					   AND ${claimGuard}`,
				).bind(id, row.monitor_id, rule.id, desired, nowIso, nowIso, reasonFor(status), row.monitor_id, row.monitor_id, claimId),
			);
			notifications.push({ stmt: statements.length - 1, message: message(row, id, event, details, reasonFor(status)) });
		} else if (rule && open) {
			const promote = desired === 'critical' && open.severity !== 'critical';
			const nowExpired = status === 'EXPIRED' && !(open.reason ?? '').startsWith('SSL certificate expired');
			if (promote || nowExpired || (desired === 'warning' && open.severity === 'critical')) {
				// Promotion (and the first EXPIRED observation) notifies; a downgrade after a confirmed
				// observation is applied silently.
				statements.push(
					env.DB.prepare(
						`UPDATE incidents SET alert_rule_id = ?, severity = ?, reason = ?, last_notified_at = ?
						 WHERE id = ? AND status = 'open' AND ${claimGuard}`,
					).bind(rule.id, desired, reasonFor(status), nowIso, open.id, row.monitor_id, claimId),
				);
				if (promote || nowExpired) notifications.push({ stmt: statements.length - 1, message: message(row, open.id, event, details, reasonFor(status)) });
			}
		}
	}

	// Probe health: a successful observation clears a stale incident.
	const staleInc = incidents.find((i) => i.klass === SSL_PROBE_CLASS);
	if (staleInc) {
		statements.push(
			env.DB.prepare(`UPDATE incidents SET status = 'resolved', resolved_at = ? WHERE id = ? AND status = 'open' AND ${claimGuard}`).bind(
				nowIso,
				staleInc.id,
				row.monitor_id,
				claimId,
			),
		);
		notifications.push({ stmt: statements.length - 1, message: message(row, staleInc.id, 'ssl_probe_recovered', details) });
	}

	// State last: the claim guard above still sees the claim; this write releases it.
	statements.push(
		env.DB.prepare(
			`UPDATE certificate_state SET
			   not_before = ?, not_after = ?, issuer = ?, subject = ?, fingerprint_sha256 = ?, tls_version = ?, hostname_matches = ?,
			   pending_fingerprint = ?, pending_not_after = ?, pending_count = ?,
			   certificate_status = ?, probe_status = 'OK', probe_error_kind = NULL, last_error = NULL, consecutive_errors = 0,
			   last_success_at = ?, last_attempt_at = ?, next_check_at = ?, claim_id = NULL, claimed_until = NULL
			 WHERE monitor_id = ? AND claim_id = ?`,
		).bind(
			iso(confirmed.notBefore),
			iso(confirmed.notAfter),
			confirmed.issuer,
			confirmed.subject,
			confirmed.fingerprint,
			confirmed.tlsVersion,
			confirmed.hostnameMatches,
			decision.pending?.fingerprint ?? null,
			decision.pending ? iso(decision.pending.notAfter) : null,
			decision.pending?.count ?? 0,
			status,
			nowIso,
			nowIso,
			iso(nextCheck),
			row.monitor_id,
			claimId,
		),
	);

	log('info', 'cert_probe.result', {
		monitorId: row.monitor_id,
		endpoint: endpointLabel(row),
		ok: true,
		tlsVersion: result.tlsVersion,
		notAfter: iso(meta.notAfter),
		confirmed: decision.confirm,
		pendingCount: decision.pending?.count ?? 0,
		status,
		hostnameMatches: meta.hostnameMatches,
		nextCheckAt: iso(nextCheck),
		durationMs: result.durationMs,
		coldStart: result.coldStart,
	});
	return { statements, notifications };
}

function applyFailure(
	env: Env,
	row: CertRow & { endpoint: CertEndpoint },
	result: Extract<CertProbeResult, { ok: false }>,
	incidents: OpenIncident[],
	claimId: string,
	now: number,
): Plan {
	const errors = (row.consecutive_errors ?? 0) + 1;
	const status = (row.certificate_status ?? 'UNKNOWN') as CertificateStatus;
	const nextCheck = nextCheckAfterFailure(now, errors, status);
	const error = CLOUDFLARE_PROXY_ERROR.test(result.error) ? `${result.error} — ${EDGE_HINT}` : result.error;
	const updated: CertRow = { ...row, consecutive_errors: errors, probe_error_kind: result.kind, last_error: error };

	const plan = staleCheck(env, { ...updated, endpoint: row.endpoint }, incidents, now, claimId) ?? { statements: [], notifications: [] };
	const probeStatus: ProbeStatus = plan.statements.length > 0 || row.probe_status === 'STALE' ? 'STALE' : 'ERROR';
	plan.statements.push(
		env.DB.prepare(
			`UPDATE certificate_state SET probe_status = ?, probe_error_kind = ?, last_error = ?, consecutive_errors = ?,
			   last_attempt_at = ?, next_check_at = ?, claim_id = NULL, claimed_until = NULL
			 WHERE monitor_id = ? AND claim_id = ?`,
		).bind(probeStatus, result.kind, error.slice(0, 500), errors, iso(now), iso(nextCheck), row.monitor_id, claimId),
	);
	log('warn', 'cert_probe.result', {
		monitorId: row.monitor_id,
		endpoint: endpointLabel(row),
		ok: false,
		kind: result.kind,
		error,
		consecutiveErrors: errors,
		nextCheckAt: iso(nextCheck),
		durationMs: result.durationMs,
		coldStart: result.coldStart,
	});
	return plan;
}

/**
 * Opens the "certificate check stale" incident when no successful observation is recent enough.
 * With a claim (failure path) the writes are claim-guarded; without one (rows not probed this tick)
 * they only apply while nobody holds a claim on the row.
 */
function staleCheck(env: Env, row: CertRow & { endpoint: CertEndpoint }, incidents: OpenIncident[], now: number, claimId: string | null): Plan | null {
	if (incidents.some((i) => i.klass === SSL_PROBE_CLASS)) return null;
	const status = (row.certificate_status ?? 'UNKNOWN') as CertificateStatus;
	const lifetime = row.not_before && row.not_after ? ms(row.not_after) - ms(row.not_before) : null;
	const since = ms(row.monitoring_since);
	if (!isStale(now, row.last_success_at ? ms(row.last_success_at) : null, Number.isFinite(since) ? since : now, status, lifetime)) return null;

	// Without a claim, only act if the row is unclaimed AND still the one we judged stale: same
	// endpoint and no success recorded since our snapshot (another invocation may have just probed it).
	const snapshotCond = `(claimed_until IS NULL OR claimed_until <= ?) AND last_success_at IS ? AND hostname = ? AND port = ? AND sni = ?`;
	const snapshotCondArgs = [iso(now), row.last_success_at, row.hostname, row.port, row.sni];
	const snapshotGuard = `EXISTS (SELECT 1 FROM certificate_state WHERE monitor_id = ? AND ${snapshotCond})`;
	const snapshotArgs = [row.monitor_id, ...snapshotCondArgs];
	const guard = claimId ? claimGuard : snapshotGuard;
	const guardArgs = claimId ? [row.monitor_id, claimId] : snapshotArgs;
	const nowIso = iso(now);
	const id = crypto.randomUUID();
	const reason = row.probe_error_kind ? `${row.probe_error_kind}${row.last_error ? `: ${row.last_error}` : ''}` : 'no successful check yet';
	const statements: D1PreparedStatement[] = [
		// The probe-health rule is created by import; recreate it if an old import predates it.
		env.DB.prepare(
			`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES (?, ?, '${SSL_PROBE_CLASS}', 'gt', 0, 'warning', 1, 1, 0, 1)`,
		).bind(`${row.monitor_id}-ssl-probe`, row.monitor_id),
		env.DB.prepare(
			`INSERT INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, last_notified_at, reason)
			 SELECT ?, ?, ?, 'open', 'warning', ?, ?, ?
			 WHERE NOT EXISTS (SELECT 1 FROM incidents i JOIN alert_rules ar ON ar.id = i.alert_rule_id
			                   WHERE i.monitor_id = ? AND i.status = 'open' AND ar.metric_name = '${SSL_PROBE_CLASS}')
			   AND ${guard}`,
		).bind(id, row.monitor_id, `${row.monitor_id}-ssl-probe`, nowIso, nowIso, `Certificate check stale (${reason})`.slice(0, 500), row.monitor_id, ...guardArgs),
	];
	if (!claimId) {
		statements.push(
			env.DB.prepare(`UPDATE certificate_state SET probe_status = 'STALE' WHERE monitor_id = ? AND ${snapshotCond}`).bind(row.monitor_id, ...snapshotCondArgs),
		);
	}
	return {
		statements,
		notifications: [
			{
				stmt: 1,
				message: message(
					row,
					id,
					'ssl_probe_stale',
					{ endpoint: endpointLabel(row), notAfter: row.not_after ?? undefined, lastSuccessAt: row.last_success_at, reason: row.last_error ? `${row.probe_error_kind}: ${row.last_error}` : (row.probe_error_kind ?? undefined) },
					`Certificate check stale (${reason})`,
				),
			},
		],
	};
}

function shortIssuer(issuer: string): string {
	const o = /(?:^|,\s*)O=([^,]+)/.exec(issuer)?.[1];
	const cn = /(?:^|,\s*)CN=([^,]+)/.exec(issuer)?.[1];
	return [o, cn].filter(Boolean).join(' ') || issuer;
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
	const map = new Map<string, T[]>();
	for (const item of items) {
		const k = key(item);
		const list = map.get(k) ?? [];
		list.push(item);
		map.set(k, list);
	}
	return map;
}
