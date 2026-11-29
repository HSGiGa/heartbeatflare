// Certificate monitoring cron (src/cert-monitor.ts) end to end: D1 state, claims, incidents and
// notifications, probing the local TLS servers from test/tls-servers.global.ts.
import { env } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import worker from '../src/index';
import { CERT_CRON, MAX_CERT_PROBES_PER_TICK, handleCertificateTick } from '../src/cert-monitor';
import type { NotificationMessage } from '../src/types';
// @ts-expect-error vite ?raw import
import m01 from '../migrations/0001_initial_schema.sql?raw';
// @ts-expect-error vite ?raw import
import m02 from '../migrations/0002_monitor_vpc_binding.sql?raw';
// @ts-expect-error vite ?raw import
import m03 from '../migrations/0003_check_lease.sql?raw';
// @ts-expect-error vite ?raw import
import m04 from '../migrations/0004_http_check_fields.sql?raw';
// @ts-expect-error vite ?raw import
import m05 from '../migrations/0005_certificate_state.sql?raw';

const ports = inject('tlsPorts');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function applyMigration(sql: string) {
	const stripped = sql
		.split('\n')
		.map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
		.join('\n');
	for (const stmt of stripped.split(';').map((s) => s.trim()).filter(Boolean)) {
		await env.DB.prepare(stmt).run();
	}
}

interface Seed {
	type?: 'http' | 'tcp';
	target?: string;
	sni?: string | null;
	sslCheck?: number;
	edge?: number;
	rules?: boolean;
}

async function seed(id: string, s: Seed = {}) {
	await env.DB.prepare(
		`INSERT INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled, ssl_check, ssl_sni, ssl_edge_managed)
		 VALUES (?, ?, ?, 'external', 'public', ?, 60, 1, ?, ?, ?)`,
	)
		.bind(id, `Mon ${id}`, s.type ?? 'http', s.target ?? `https://127.0.0.1:${ports.both}/`, s.sslCheck ?? 1, s.sni ?? null, s.edge ?? 0)
		.run();
	if (s.rules !== false) {
		const rule = env.DB.prepare(
			`INSERT INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0, 1)`,
		);
		await env.DB.batch([
			rule.bind(`${id}-ssl-warn`, id, 'ssl_expiry', 'lt', 7, 'warning'),
			rule.bind(`${id}-ssl-crit`, id, 'ssl_expiry', 'lt', 1, 'critical'),
			rule.bind(`${id}-ssl-probe`, id, 'ssl_probe', 'gt', 0, 'warning'),
		]);
	}
}

const state = (id: string) => env.DB.prepare(`SELECT * FROM certificate_state WHERE monitor_id = ?`).bind(id).first<Record<string, unknown>>();
const incidents = (id: string) =>
	env.DB.prepare(
		`SELECT i.id, i.status, i.severity, i.reason, ar.metric_name FROM incidents i JOIN alert_rules ar ON ar.id = i.alert_rule_id WHERE i.monitor_id = ? ORDER BY i.started_at`,
	)
		.bind(id)
		.all<{ id: string; status: string; severity: string; reason: string; metric_name: string }>()
		.then((r) => r.results);
const makeDue = (id: string) => env.DB.prepare(`UPDATE certificate_state SET next_check_at = ? WHERE monitor_id = ?`).bind(new Date(Date.now() - 1000).toISOString(), id).run();

let sent: NotificationMessage[];

beforeAll(async () => {
	for (const sql of [m01, m02, m03, m04, m05]) await applyMigration(sql as string);
});

beforeEach(async () => {
	await env.DB.batch([env.DB.prepare('DELETE FROM incidents'), env.DB.prepare('DELETE FROM maintenance_windows'), env.DB.prepare('DELETE FROM monitors')]);
	sent = [];
	vi.spyOn(env.NOTIFICATION_QUEUE as unknown as Queue<NotificationMessage>, 'send').mockImplementation(async (m: NotificationMessage) => {
		sent.push(m);
	});
});

afterEach(() => vi.restoreAllMocks());

describe('certificate monitoring', () => {
	it('first tick creates state from the live certificate; a valid certificate opens nothing', async () => {
		await seed('ok');
		await handleCertificateTick(env, Date.now());
		const s = await state('ok');
		expect(s).toMatchObject({ hostname: '127.0.0.1', port: ports.both, certificate_status: 'VALID', probe_status: 'OK', consecutive_errors: 0, tls_version: '1.3' });
		expect(s!.not_after).toBe('2126-01-01T00:00:00.000Z');
		expect(s!.claim_id).toBeNull();
		// 100-year certificate → next check in ~12h (minus ≤10% jitter).
		const next = Date.parse(s!.next_check_at as string) - Date.now();
		expect(next).toBeGreaterThan(10.7 * HOUR);
		expect(next).toBeLessThanOrEqual(12 * HOUR);
		expect(await incidents('ok')).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('a legacy false SSL incident is resolved by the first confirmed observation, once', async () => {
		await seed('legacy');
		await env.DB.prepare(
			`INSERT INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('legacy-inc', 'legacy', 'legacy-ssl-warn', 'open', 'warning', '2026-11-28T05:59:00Z', 'SSL cert expires in 6 day(s)')`,
		).run();
		await handleCertificateTick(env, Date.now());
		expect((await incidents('legacy'))[0]).toMatchObject({ id: 'legacy-inc', status: 'resolved' });
		expect(sent).toEqual([expect.objectContaining({ incidentId: 'legacy-inc', eventType: 'ssl_renewed', details: expect.objectContaining({ renewed: false }) })]);
		await makeDue('legacy');
		await handleCertificateTick(env, Date.now());
		expect(sent).toHaveLength(1);
	});

	it('an expired certificate opens one critical incident and notifies ssl_expired once', async () => {
		await seed('exp', { sni: 'expired.test' });
		await handleCertificateTick(env, Date.now());
		expect(await state('exp')).toMatchObject({ certificate_status: 'EXPIRED', sni: 'expired.test' });
		const [inc] = await incidents('exp');
		expect(inc).toMatchObject({ status: 'open', severity: 'critical', metric_name: 'ssl_expiry' });
		expect(sent.map((m) => m.eventType)).toEqual(['ssl_expired']);
		expect(sent[0]!.details).toMatchObject({ endpoint: `127.0.0.1:${ports.both}`, notAfter: '2021-01-01T00:00:00.000Z' });
		// Re-check: still expired, no duplicate incident or notification.
		await makeDue('exp');
		await handleCertificateTick(env, Date.now());
		expect(await incidents('exp')).toHaveLength(1);
		expect(sent).toHaveLength(1);
	});

	it('explicit ssl_expiry rules are literal: a huge warning threshold puts a valid cert in WARNING', async () => {
		await seed('warn');
		await env.DB.batch([
			env.DB.prepare(`UPDATE alert_rules SET enabled = 0 WHERE id = 'warn-ssl-warn'`),
			env.DB.prepare(
				`INSERT INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
				 VALUES ('warn-alert-0', 'warn', 'ssl_expiry', 'lt', 99999, 'warning', 1, 1, 0, 1)`,
			),
		]);
		await handleCertificateTick(env, Date.now());
		expect(await state('warn')).toMatchObject({ certificate_status: 'WARNING' });
		expect(await incidents('warn')).toEqual([expect.objectContaining({ status: 'open', severity: 'warning' })]);
		expect(sent.map((m) => m.eventType)).toEqual(['ssl_expiring']);
	});

	it('a failed probe changes nothing but probe health and backs off', async () => {
		await seed('fail', { type: 'tcp', target: `127.0.0.1:${ports.refused}` });
		await handleCertificateTick(env, Date.now());
		const s = await state('fail');
		expect(s).toMatchObject({ probe_status: 'ERROR', certificate_status: 'UNKNOWN', consecutive_errors: 1, not_after: null });
		expect(['connect', 'closed']).toContain(s!.probe_error_kind);
		const next = Date.parse(s!.next_check_at as string) - Date.now();
		expect(next).toBeGreaterThan(4 * 60_000);
		expect(next).toBeLessThanOrEqual(5 * 60_000);
		expect(await incidents('fail')).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('failures never overwrite a confirmed certificate or resolve its incident', async () => {
		await seed('keep', { sni: 'expired.test' });
		await handleCertificateTick(env, Date.now());
		expect(await incidents('keep')).toHaveLength(1);
		// Endpoint now refuses connections; keep the same endpoint row (only the server changes).
		await env.DB.prepare(`UPDATE monitors SET scrape_url = ? WHERE id = 'keep'`).bind(`https://127.0.0.1:${ports.refused}/`).run();
		await env.DB.prepare(`UPDATE certificate_state SET port = ? WHERE monitor_id = 'keep'`).bind(ports.refused).run();
		await makeDue('keep');
		await handleCertificateTick(env, Date.now());
		expect(await state('keep')).toMatchObject({ probe_status: 'ERROR', certificate_status: 'EXPIRED', not_after: '2021-01-01T00:00:00.000Z' });
		expect((await incidents('keep'))[0]).toMatchObject({ status: 'open' });
	});

	it('stale data opens a separate probe-health incident, cleared by the next success', async () => {
		await seed('stale', { type: 'tcp', target: `127.0.0.1:${ports.refused}` });
		await handleCertificateTick(env, Date.now()); // creates the row, first failure
		await env.DB.prepare(`UPDATE certificate_state SET monitoring_since = ? WHERE monitor_id = 'stale'`).bind(new Date(Date.now() - 2 * DAY).toISOString()).run();
		await makeDue('stale');
		await handleCertificateTick(env, Date.now());
		expect(await state('stale')).toMatchObject({ probe_status: 'STALE' });
		expect(await incidents('stale')).toEqual([expect.objectContaining({ status: 'open', metric_name: 'ssl_probe' })]);
		expect(sent.map((m) => m.eventType)).toEqual(['ssl_probe_stale']);
		// Once: the next failing tick does not reopen or renotify.
		await makeDue('stale');
		await handleCertificateTick(env, Date.now());
		expect(sent).toHaveLength(1);
		// The endpoint recovers (direct TLS on the tls12 server, same row).
		await env.DB.prepare(`UPDATE monitors SET scrape_url = ? WHERE id = 'stale'`).bind(`127.0.0.1:${ports.tls12}`).run();
		await env.DB.prepare(`UPDATE certificate_state SET port = ? WHERE monitor_id = 'stale'`).bind(ports.tls12).run();
		await makeDue('stale');
		await handleCertificateTick(env, Date.now());
		expect(await state('stale')).toMatchObject({ probe_status: 'OK', certificate_status: 'VALID', tls_version: '1.2' });
		expect((await incidents('stale'))[0]).toMatchObject({ status: 'resolved' });
		expect(sent.map((m) => m.eventType)).toEqual(['ssl_probe_stale', 'ssl_probe_recovered']);
	});

	it('a newer certificate needs two consecutive sightings before it replaces the confirmed one', async () => {
		await seed('renew', { sni: 'expired.test' });
		await handleCertificateTick(env, Date.now());
		expect(sent.map((m) => m.eventType)).toEqual(['ssl_expired']);
		// The server now presents a renewed certificate.
		await env.DB.prepare(`UPDATE monitors SET ssl_sni = 'rsa.test' WHERE id = 'renew'`).run();
		await env.DB.prepare(`UPDATE certificate_state SET sni = 'rsa.test' WHERE monitor_id = 'renew'`).run();
		await makeDue('renew');
		await handleCertificateTick(env, Date.now());
		expect(await state('renew')).toMatchObject({ certificate_status: 'EXPIRED', pending_count: 1 });
		expect((await incidents('renew'))[0]).toMatchObject({ status: 'open' });
		await makeDue('renew');
		await handleCertificateTick(env, Date.now());
		expect(await state('renew')).toMatchObject({ certificate_status: 'VALID', pending_count: 0, not_after: '2126-01-01T00:00:00.000Z' });
		expect((await incidents('renew'))[0]).toMatchObject({ status: 'resolved' });
		expect(sent.map((m) => m.eventType)).toEqual(['ssl_expired', 'ssl_renewed']);
		expect(sent[1]!.details).toMatchObject({ renewed: true });
	});

	it('a changed endpoint resets the row', async () => {
		await seed('move', { sni: 'expired.test' });
		await handleCertificateTick(env, Date.now());
		await env.DB.prepare(`UPDATE monitors SET scrape_url = ? WHERE id = 'move'`).bind(`https://127.0.0.1:${ports.tls12}/`).run();
		await handleCertificateTick(env, Date.now());
		expect(await state('move')).toMatchObject({ port: ports.tls12, certificate_status: 'EXPIRED', tls_version: '1.2' });
	});

	it('claims: at most MAX_CERT_PROBES_PER_TICK per tick, and a claimed row is not probed again', async () => {
		for (let i = 0; i < MAX_CERT_PROBES_PER_TICK + 2; i++) await seed(`many-${i}`, { rules: false });
		await handleCertificateTick(env, Date.now());
		const probed = await env.DB.prepare(`SELECT COUNT(*) AS n FROM certificate_state WHERE last_attempt_at IS NOT NULL`).first<{ n: number }>();
		expect(probed!.n).toBe(MAX_CERT_PROBES_PER_TICK);
		// Another invocation holds a claim on one of the remaining rows.
		const rest = await env.DB.prepare(`SELECT monitor_id FROM certificate_state WHERE last_attempt_at IS NULL ORDER BY monitor_id`).all<{ monitor_id: string }>();
		await env.DB.prepare(`UPDATE certificate_state SET claim_id = 'other', claimed_until = ? WHERE monitor_id = ?`)
			.bind(new Date(Date.now() + 60_000).toISOString(), rest.results[0]!.monitor_id)
			.run();
		await handleCertificateTick(env, Date.now());
		expect(await state(rest.results[0]!.monitor_id)).toMatchObject({ claim_id: 'other', last_attempt_at: null });
		expect(await state(rest.results[1]!.monitor_id)).toMatchObject({ probe_status: 'OK' });
	});

	it('a result whose claim was lost is discarded (no state, incident or notification)', async () => {
		await seed('lost', { sni: 'expired.test' });
		const original = env.DB.batch.bind(env.DB);
		// Simulate a newer invocation re-claiming the row while this probe is in flight.
		vi.spyOn(env.DB, 'batch').mockImplementation(async (stmts) => {
			await env.DB.prepare(`UPDATE certificate_state SET claim_id = 'newer' WHERE monitor_id = 'lost'`).run();
			return original(stmts);
		});
		await handleCertificateTick(env, Date.now());
		vi.mocked(env.DB.batch).mockRestore();
		expect(await state('lost')).toMatchObject({ claim_id: 'newer', certificate_status: 'UNKNOWN' });
		expect(await incidents('lost')).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('stale check does not fire if another invocation recorded a success after our snapshot', async () => {
		await seed('race', { type: 'tcp', target: `127.0.0.1:${ports.refused}` });
		await handleCertificateTick(env, Date.now()); // row + first failure
		// Stale by age, but not due: this tick only runs the (unclaimed) stale path.
		await env.DB.prepare(`UPDATE certificate_state SET monitoring_since = ?, next_check_at = ? WHERE monitor_id = 'race'`)
			.bind(new Date(Date.now() - 2 * DAY).toISOString(), new Date(Date.now() + HOUR).toISOString())
			.run();
		const original = env.DB.batch.bind(env.DB);
		vi.spyOn(env.DB, 'batch').mockImplementation(async (stmts) => {
			// A concurrent invocation's successful probe lands between our read and our write.
			await env.DB.prepare(`UPDATE certificate_state SET last_success_at = ?, probe_status = 'OK' WHERE monitor_id = 'race'`).bind(new Date().toISOString()).run();
			return original(stmts);
		});
		await handleCertificateTick(env, Date.now());
		vi.mocked(env.DB.batch).mockRestore();
		expect(await state('race')).toMatchObject({ probe_status: 'OK' });
		expect(await incidents('race')).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('an endpoint change waits while another invocation holds the claim', async () => {
		await seed('busy', { sni: 'expired.test' });
		await handleCertificateTick(env, Date.now());
		const before = await state('busy');
		await env.DB.prepare(`UPDATE certificate_state SET claim_id = 'other', claimed_until = ? WHERE monitor_id = 'busy'`).bind(new Date(Date.now() + 60_000).toISOString()).run();
		await env.DB.prepare(`UPDATE monitors SET scrape_url = ? WHERE id = 'busy'`).bind(`https://127.0.0.1:${ports.tls12}/`).run();
		await handleCertificateTick(env, Date.now());
		// Not reset, not probed: the in-flight probe's claim and row survive.
		expect(await state('busy')).toMatchObject({ claim_id: 'other', port: ports.both, not_after: before!.not_after, last_attempt_at: before!.last_attempt_at });
		// Claim expires → the next tick resets and probes the new endpoint.
		await env.DB.prepare(`UPDATE certificate_state SET claimed_until = ? WHERE monitor_id = 'busy'`).bind(new Date(Date.now() - 1000).toISOString()).run();
		await handleCertificateTick(env, Date.now());
		expect(await state('busy')).toMatchObject({ port: ports.tls12, tls_version: '1.2', claim_id: null });
	});

	it('a late reset from an invocation with an old snapshot never erases a newer probe result', async () => {
		await seed('late', { sni: 'expired.test' });
		await handleCertificateTick(env, Date.now()); // row on the old endpoint (ports.both)
		await env.DB.prepare(`UPDATE monitors SET scrape_url = ? WHERE id = 'late'`).bind(`https://127.0.0.1:${ports.tls12}/`).run();
		const original = env.DB.batch.bind(env.DB);
		let first = true;
		vi.spyOn(env.DB, 'batch').mockImplementation(async (stmts) => {
			if (first) {
				first = false;
				// Another invocation already reset the row to the new endpoint and recorded a result.
				await env.DB.prepare(
					`UPDATE certificate_state SET port = ?, not_after = '2030-01-01T00:00:00.000Z', last_success_at = ?, next_check_at = ?, claim_id = NULL, claimed_until = NULL WHERE monitor_id = 'late'`,
				)
					.bind(ports.tls12, new Date().toISOString(), new Date(Date.now() + HOUR).toISOString())
					.run();
			}
			return original(stmts);
		});
		await handleCertificateTick(env, Date.now()); // this tick read the old endpoint and queued a reset
		vi.mocked(env.DB.batch).mockRestore();
		expect(await state('late')).toMatchObject({ port: ports.tls12, not_after: '2030-01-01T00:00:00.000Z' });
	});

	it('skips edge-managed monitors, SSL-off monitors, maintenance windows and CERT_PROBE_MODE=off', async () => {
		await seed('edge', { edge: 1, sslCheck: 0 });
		await seed('off', { sslCheck: 0 });
		await seed('maint');
		await env.DB.batch([
			env.DB.prepare(`INSERT INTO maintenance_windows (id, title, starts_at, ends_at, enabled) VALUES ('w', 'w', ?, ?, 1)`).bind(
				new Date(Date.now() - HOUR).toISOString(),
				new Date(Date.now() + HOUR).toISOString(),
			),
			env.DB.prepare(`INSERT INTO maintenance_window_monitors (window_id, monitor_id) VALUES ('w', 'maint')`),
		]);
		await handleCertificateTick(env, Date.now());
		expect(await state('edge')).toBeNull();
		expect(await state('off')).toBeNull();
		expect(await state('maint')).toMatchObject({ last_attempt_at: null });

		await seed('killed');
		await handleCertificateTick({ ...env, CERT_PROBE_MODE: 'off' } as Env, Date.now());
		expect(await state('killed')).toBeNull();
	});

	it('the */5 trigger runs certificate monitoring, not the availability tick', async () => {
		await seed('cron');
		const spy = vi.spyOn(console, 'log');
		await worker.scheduled!({ cron: CERT_CRON, scheduledTime: Date.now(), type: 'scheduled', noRetry() {} } as ScheduledController, env, {
			waitUntil() {},
			passThroughOnException() {},
		} as unknown as ExecutionContext);
		const events = spy.mock.calls.map((c) => {
			try {
				return (JSON.parse(String(c[0])) as { event?: string }).event;
			} catch {
				return undefined;
			}
		});
		expect(events).toContain('cert_probe.tick');
		expect(events).not.toContain('scheduler.tick');
		expect(await state('cron')).toMatchObject({ probe_status: 'OK' });
	});
});
