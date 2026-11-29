// Certificate-probe shadow cron: picks one SSL monitor per */5 tick, probes its real endpoint and
// only logs — no D1 writes, no incidents — and never runs the availability tick.
import { env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import worker from '../src/index';
import { CERT_SHADOW_CRON, handleCertShadow } from '../src/cert-shadow';
// @ts-expect-error vite ?raw import
import m01 from '../migrations/0001_initial_schema.sql?raw';
// @ts-expect-error vite ?raw import
import m02 from '../migrations/0002_monitor_vpc_binding.sql?raw';
// @ts-expect-error vite ?raw import
import m03 from '../migrations/0003_check_lease.sql?raw';
// @ts-expect-error vite ?raw import
import m04 from '../migrations/0004_http_check_fields.sql?raw';

const ports = inject('tlsPorts');

async function applyMigration(sql: string) {
	const stripped = sql
		.split('\n')
		.map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
		.join('\n');
	for (const stmt of stripped.split(';').map((s) => s.trim()).filter(Boolean)) {
		await env.DB.prepare(stmt).run();
	}
}

function shadowLogs(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
	return spy.mock.calls
		.map((c: unknown[]) => {
			try {
				return JSON.parse(String(c[0])) as Record<string, unknown>;
			} catch {
				return null;
			}
		})
		.filter((l: Record<string, unknown> | null): l is Record<string, unknown> => l?.event === 'cert_probe.shadow');
}

async function counts(): Promise<string> {
	const row = await env.DB.prepare(
		`SELECT (SELECT COUNT(*) FROM incidents) AS i, (SELECT COUNT(*) FROM monitor_executions) AS e, (SELECT COUNT(*) FROM metric_series) AS m`,
	).first<{ i: number; e: number; m: number }>();
	return JSON.stringify(row);
}

beforeAll(async () => {
	for (const sql of [m01, m02, m03, m04]) await applyMigration(sql as string);
	const insert = env.DB.prepare(
		`INSERT INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled, ssl_check)
		 VALUES (?, ?, ?, ?, 'public', ?, 60, 1, ?)`,
	);
	await env.DB.batch([
		insert.bind('a-https', 'HTTPS', 'http', 'external', `https://127.0.0.1:${ports.both}/`, 1),
		insert.bind('b-tcp-tls', 'MQTTS', 'tcp', 'external', `127.0.0.1:${ports.tls12}`, 1),
		insert.bind('b2-tcp-plain', 'SMTP', 'tcp', 'external', `127.0.0.1:${ports.plain}`, 1),
		// Not candidates: SSL off, plain http, internal mode.
		insert.bind('c-ssl-off', 'Off', 'http', 'external', `https://127.0.0.1:${ports.both}/`, 0),
		insert.bind('d-plain', 'Plain', 'http', 'external', 'http://127.0.0.1/', 1),
		insert.bind('e-internal', 'Internal', 'tcp', 'internal', `127.0.0.1:${ports.tls12}`, 1),
	]);
	await env.DB.prepare(`INSERT INTO monitor_state (monitor_id, status, ssl_not_after) VALUES ('a-https', 'up', '2026-12-05T00:00:00.000Z')`).run();
});

afterEach(() => vi.restoreAllMocks());

describe('certificate shadow cron', () => {
	it('probes candidates round-robin by tick and logs the live certificate next to the legacy value', async () => {
		const spy = vi.spyOn(console, 'log');
		const warn = vi.spyOn(console, 'warn');
		const before = await counts();
		await handleCertShadow(env, 0); // tick 0 → a-https
		await handleCertShadow(env, 5 * 60_000); // tick 1 → b-tcp-tls
		await handleCertShadow(env, 10 * 60_000); // tick 2 → b2-tcp-plain (plaintext service)
		await handleCertShadow(env, 15 * 60_000); // tick 3 → wraps to a-https
		const logs = shadowLogs(spy);
		expect(logs.map((l) => l.monitorId)).toEqual(['a-https', 'b-tcp-tls', 'a-https']);
		// The plaintext tcp service is probed, not skipped, and its failure is flagged.
		expect(shadowLogs(warn)).toEqual([expect.objectContaining({ monitorId: 'b2-tcp-plain', ok: false, maybeNotDirectTls: true })]);
		expect(logs[0]).toMatchObject({ ok: true, endpoint: `127.0.0.1:${ports.both}`, tlsVersion: '1.3', legacyNotAfter: '2026-12-05T00:00:00.000Z' });
		expect(logs[0]!.notAfter).toBe('2126-01-01T00:00:00.000Z');
		expect(typeof logs[0]!.legacyDiffDays).toBe('number');
		expect(logs[1]).toMatchObject({ ok: true, endpoint: `127.0.0.1:${ports.tls12}`, tlsVersion: '1.2', legacyNotAfter: null });
		// Shadow mode is read-only.
		expect(await counts()).toBe(before);
	});

	it('the */5 trigger runs only the shadow check, not the availability tick', async () => {
		const spy = vi.spyOn(console, 'log');
		await worker.scheduled!({ cron: CERT_SHADOW_CRON, scheduledTime: 0, type: 'scheduled', noRetry() {} } as ScheduledController, env, {
			waitUntil() {},
			passThroughOnException() {},
		} as unknown as ExecutionContext);
		const events = spy.mock.calls.map((c: unknown[]) => {
			try {
				return (JSON.parse(String(c[0])) as { event?: string }).event;
			} catch {
				return undefined;
			}
		});
		expect(events).toContain('cert_probe.shadow');
		expect(events).not.toContain('scheduler.tick');
	});
});
