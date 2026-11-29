import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import worker from '../src/index';
import { _invalidateAuthCache, resolveAuthConfig } from '../src/auth';
import { publicCacheKey } from '../src/routes';
import { CONNECTIVITY_CLASS, evaluateAlerts } from '../src/alerts';
import { handleScheduled } from '../src/scheduler';
import type { AlertRuleDbRow, MonitorRow } from '../src/types';
// Apply the single consolidated baseline so the test schema matches production. If the schema is
// ever split into further migrations, import and apply each one here in order.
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

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const expectedSiteTitle = env.SITE_TITLE?.trim() || 'HeartbeatFlare';

function escapeHtml(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Mint a valid Cloudflare Access JWT for tests: generate an RSA keypair, publish its public key as the
// JWKS that getVerifiedPayload fetches (seeded into caches.default so verification is fully offline),
// and sign a token whose aud/exp match the seeded auth_config (team_name 'test-team', aud 'test-aud-123').
async function makeAccessJwt(overrides: { aud?: string; exp?: number; email?: string } = {}): Promise<string> {
	const b64url = (input: Uint8Array | ArrayBuffer): string => {
		const arr = input instanceof Uint8Array ? input : new Uint8Array(input);
		let s = '';
		for (const b of arr) s += String.fromCharCode(b);
		return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	};
	const b64urlJson = (obj: unknown): string => b64url(new TextEncoder().encode(JSON.stringify(obj)));

	const { publicKey, privateKey } = await crypto.subtle.generateKey(
		{ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	);
	const kid = 'test-key-1';
	const jwk = (await crypto.subtle.exportKey('jwk', publicKey)) as JsonWebKey;
	jwk.kid = kid;
	jwk.alg = 'RS256';

	// Seed the JWKS endpoint getVerifiedPayload reads for team_name 'test-team' so no network is hit.
	const certsUrl = 'https://test-team.cloudflareaccess.com/cdn-cgi/access/certs';
	await caches.default.put(
		certsUrl,
		new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' } }),
	);

	const header = b64urlJson({ alg: 'RS256', kid });
	const payload = b64urlJson({
		aud: overrides.aud ?? 'test-aud-123',
		exp: overrides.exp ?? Math.floor(Date.now() / 1000) + 3600,
		email: overrides.email ?? 'tester@example.com',
		name: 'Tester',
		sub: 'tester@example.com',
	});
	const signingInput = new TextEncoder().encode(`${header}.${payload}`);
	const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, signingInput);
	return `${header}.${payload}.${b64url(sig)}`;
}

// The edge cache (see publicCacheKey/withPublicEdgeCache in src/routes.ts) normalizes away any query
// param not in a route's allowlist, so a `?t=...` cache-busting param no longer produces a distinct
// cache entry. Tests that change fixtures and then assert on a fresh render of a cached public route
// must purge the exact same key first.
async function purgePublicCache(url: string, allowedParams: string[] = []): Promise<void> {
	await caches.default.delete(publicCacheKey(new Request(url), allowedParams));
}

async function applyMigration(sql: string) {
	const stripped = sql
		.split('\n')
		.map((line) => {
			const i = line.indexOf('--');
			return i >= 0 ? line.slice(0, i) : line;
		})
		.join('\n');
	const statements = stripped
		.split(';')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	for (const stmt of statements) {
		await env.DB.prepare(stmt).run();
	}
}

beforeAll(async () => {
	for (const sql of [m01, m02, m03, m04, m05]) {
		await applyMigration(sql as string);
	}
	await env.DB.prepare(
		`INSERT INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
	)
		.bind('tcp-example', 'TCP Example', 'tcp', 'external', 'public', '1.1.1.1:53', 60)
		.run();
	await env.DB.prepare(
		`INSERT INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
	)
		.bind('dns-example', 'DNS Example', 'dns', 'external', 'public', 'example.com', 60)
		.run();
});

describe('GET /', () => {
	it('returns HTML status page', async () => {
		const response = await SELF.fetch('https://example.com/');
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toContain('text/html');
		const html = await response.text();
		expect(html).toContain('<!DOCTYPE html>');
		expect(html).toContain(`<title>${escapeHtml(expectedSiteTitle)} Status</title>`);
	});
});

describe('GET /api/status', () => {
	// These run before auth_config is seeded, so requests are unauthenticated (public view):
	// public monitors appear, but targets and the usage block are withheld (fail-closed).
	it('includes TCP monitors from D1 (target withheld for public)', async () => {
		const response = await SELF.fetch('https://example.com/api/status');
		const body = (await response.json()) as { monitors: Array<{ id: string; type: string; target: string | null }> };
		expect(body.monitors).toContainEqual(expect.objectContaining({ id: 'tcp-example', type: 'tcp', target: null }));
	});

	it('includes DNS monitors from D1 (target withheld for public)', async () => {
		const response = await SELF.fetch('https://example.com/api/status');
		const body = (await response.json()) as { monitors: Array<{ id: string; type: string; target: string | null }> };
		expect(body.monitors).toContainEqual(expect.objectContaining({ id: 'dns-example', type: 'dns', target: null }));
	});

	it('returns JSON monitors list without usage for public (unit style)', async () => {
		const request = new IncomingRequest('http://example.com/api/status');
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toContain('application/json');
		const body = (await response.json()) as { monitors: unknown[]; d1: unknown };
		expect(Array.isArray(body.monitors)).toBe(true);
		expect(body.d1).toBeUndefined();
	});

	it('returns JSON monitors list without usage for public (integration style)', async () => {
		const response = await SELF.fetch('https://example.com/api/status');
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toContain('application/json');
		const body = (await response.json()) as { monitors: unknown[]; d1: unknown };
		expect(Array.isArray(body.monitors)).toBe(true);
		expect(body.d1).toBeUndefined();
	});
});

describe('other routes', () => {
	it('GET /other returns 404', async () => {
		const response = await SELF.fetch('https://example.com/other');
		expect(response.status).toBe(404);
	});

	it('POST / returns 404', async () => {
		const response = await SELF.fetch('https://example.com/', { method: 'POST' });
		expect(response.status).toBe(404);
	});
});

describe('history month list (skip months without incidents)', () => {
	beforeAll(async () => {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('mh-mon', 'Month History', 'http', 'external', 'public', 'https://mh.example.com', 60, 1)`,
		).run();
		await env.DB.batch([
			env.DB.prepare(
				`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, resolved_at, reason)
				 VALUES ('mh-mar', 'mh-mon', NULL, 'resolved', 'critical', '2026-03-10T00:00:00Z', '2026-03-10T01:00:00Z', 'down')`,
			),
			env.DB.prepare(
				`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, resolved_at, reason)
				 VALUES ('mh-jan', 'mh-mon', NULL, 'resolved', 'critical', '2026-01-05T00:00:00Z', '2026-01-05T01:00:00Z', 'down')`,
			),
		]);
	});

	it('GET /api/history?month= returns only months that have incidents', async () => {
		await purgePublicCache('https://example.com/api/history?month=2026-03', ['scope', 'month', 'page']);
		const response = await SELF.fetch('https://example.com/api/history?month=2026-03');
		expect(response.status).toBe(200);
		const body = (await response.json()) as { incidents: Array<{ id: string }>; month: string; months: string[] };
		expect(body.month).toBe('2026-03');
		expect(body.incidents.map((i) => i.id)).toContain('mh-mar');
		// The navigable month list spans months that actually have incidents...
		expect(body.months).toContain('2026-03');
		expect(body.months).toContain('2026-01');
		// ...and never an empty in-between month like February.
		expect(body.months).not.toContain('2026-02');
		// Sorted descending so the frontend can index prev/next directly.
		expect(body.months).toStrictEqual([...body.months].sort().reverse());
	});
});

describe('SSL cert fields', () => {
	it('/api/status includes ssl_not_after: null for monitors without cert data', async () => {
		const response = await SELF.fetch('https://example.com/api/status');
		const body = (await response.json()) as { monitors: Array<{ state: { ssl_not_after: unknown; ssl_issuer: unknown } }> };
		expect(body.monitors.every((m) => m.state.ssl_not_after === null)).toBe(true);
		expect(body.monitors.every((m) => m.state.ssl_issuer === null)).toBe(true);
	});
});

describe('incident independence', () => {
	it('opens a connectivity incident even when an SSL incident is already open', async () => {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('indep-test', 'Indep', 'http', 'external', 'public', 'https://indep.example.com', 60, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitor_state (monitor_id, status, consecutive_failures, consecutive_successes)
			 VALUES ('indep-test', 'down', 1, 0)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES ('indep-conn', 'indep-test', NULL, 'eq', 0, 'critical', 2, 2, 0, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES ('indep-ssl', 'indep-test', 'ssl_expiry', 'lt', 7, 'warning', 1, 1, 0, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('indep-ssl-inc', 'indep-test', 'indep-ssl', 'open', 'warning', '2026-01-01T00:00:00Z', 'SSL cert expires in 5 day(s)')`,
		).run();

		const monitor: MonitorRow = {
			id: 'indep-test',
			name: 'Indep',
			type: 'http',
			scrape_url: 'https://indep.example.com',
			interval_seconds: 60,
			ssl_check: 1,
			current_status: 'down',
			last_check_at: null,
			consecutive_failures: 1,
			consecutive_successes: 0,
			active_incident_id: null,
			ssl_not_after: null,
			ssl_issuer: null,
		};
		const rules: AlertRuleDbRow[] = [
			{ id: 'indep-conn', monitor_id: 'indep-test', metric_name: null, condition: 'eq', threshold: 0, severity: 'critical', failure_count: 2, recovery_count: 2, cooldown_seconds: 0, enabled: 1 },
		];
		// Only an SSL incident is active — the connectivity slot is empty
		const activeByClass = new Map([['ssl_expiry', { id: 'indep-ssl-inc', severity: 'warning' }]]);

		await evaluateAlerts(env, monitor, { status: 'down', latency_ms: 0, error: 'HTTP 500' }, 2, 0, '2026-06-11T00:00:00Z', rules, activeByClass);

		const conn = await env.DB.prepare(
			`SELECT id FROM incidents WHERE monitor_id = 'indep-test' AND status = 'open' AND alert_rule_id = 'indep-conn'`,
		).first<{ id: string }>();
		expect(conn).not.toBeNull();

		// The pre-existing SSL incident must remain open and untouched
		const ssl = await env.DB.prepare(`SELECT status FROM incidents WHERE id = 'indep-ssl-inc'`).first<{ status: string }>();
		expect(ssl?.status).toBe('open');
	});
});

describe('latency alert incidents', () => {
	// Test storage persists across `it`s in this file, so each test uses its own monitor + rule id
	// (seeded once here, since incidents have a FK to alert_rules) to stay order-independent.
	const monitorIds = ['lat-open', 'lat-second', 'lat-resolve', 'lat-down', 'lat-priority', 'lat-promote'] as const;

	function monitorFor(id: string): MonitorRow {
		return {
			id, name: id, type: 'http', scrape_url: 'https://lat.example.com',
			expected_status: null, body_match: null, interval_seconds: 60, ssl_check: 0, vpc_binding: null,
			current_status: 'up', last_check_at: null, consecutive_failures: 0, consecutive_successes: 5,
			active_incident_id: null, ssl_not_after: null, ssl_issuer: null,
		};
	}
	function ruleFor(monitorId: string): AlertRuleDbRow {
		return {
			id: `${monitorId}-rule`, monitor_id: monitorId, metric_name: 'latency', condition: 'gte', threshold: 500,
			severity: 'warning', failure_count: 1, recovery_count: 1, cooldown_seconds: 0, escalation_seconds: null, enabled: 1,
		};
	}

	beforeAll(async () => {
		for (const id of monitorIds) {
			await env.DB.prepare(
				`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
				 VALUES (?, ?, 'http', 'external', 'private', 'https://lat.example.com', 60, 1)`,
			).bind(id, id).run();
			await env.DB.prepare(
				`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
				 VALUES (?, ?, 'latency', 'gte', 500, 'warning', 1, 1, 0, 1)`,
			).bind(`${id}-rule`, id).run();
		}
	});

	it('opens a latency incident on a slow up-sample', async () => {
		await evaluateAlerts(env, monitorFor('lat-open'), { status: 'up', latency_ms: 900 }, 0, 5, '2026-06-11T00:00:00Z', [ruleFor('lat-open')], new Map());
		const inc = await env.DB.prepare(
			`SELECT status, reason FROM incidents WHERE monitor_id = 'lat-open' AND status = 'open'`,
		).first<{ status: string; reason: string }>();
		expect(inc).not.toBeNull();
		expect(inc?.reason).toContain('900ms');
	});

	it('does not open a second incident while one is already open', async () => {
		const active = new Map([['latency', { id: 'existing-lat', severity: 'warning' }]]);
		await evaluateAlerts(env, monitorFor('lat-second'), { status: 'up', latency_ms: 1200 }, 0, 6, '2026-06-11T00:01:00Z', [ruleFor('lat-second')], active);
		const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM incidents WHERE monitor_id = 'lat-second'`).first<{ n: number }>();
		expect(count?.n).toBe(0);
	});

	it('resolves the latency incident on a fast up-sample', async () => {
		await env.DB.prepare(
			`INSERT INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('lat-resolve-inc', 'lat-resolve', 'lat-resolve-rule', 'open', 'warning', '2026-06-11T00:00:00Z', 'Latency 900ms exceeds 500ms')`,
		).run();
		const active = new Map([['latency', { id: 'lat-resolve-inc', severity: 'warning' }]]);
		await evaluateAlerts(env, monitorFor('lat-resolve'), { status: 'up', latency_ms: 120 }, 0, 7, '2026-06-11T00:02:00Z', [ruleFor('lat-resolve')], active);
		const resolved = await env.DB.prepare(`SELECT status FROM incidents WHERE id = 'lat-resolve-inc'`).first<{ status: string }>();
		expect(resolved?.status).toBe('resolved');
	});

	it('does not evaluate latency on a down sample', async () => {
		await evaluateAlerts(env, monitorFor('lat-down'), { status: 'down', latency_ms: 5000, error: 'HTTP 500' }, 1, 0, '2026-06-11T00:03:00Z', [ruleFor('lat-down')], new Map());
		const inc = await env.DB.prepare(`SELECT COUNT(*) AS n FROM incidents WHERE monitor_id = 'lat-down'`).first<{ n: number }>();
		expect(inc?.n).toBe(0);
	});

	it('opens against the highest-severity rule when multiple thresholds breach', async () => {
		const warning = ruleFor('lat-priority');
		const critical: AlertRuleDbRow = { ...warning, id: 'lat-priority-critical', threshold: 1000, severity: 'critical' };
		await env.DB.prepare(
			`INSERT INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES (?, 'lat-priority', 'latency', 'gte', 1000, 'critical', 1, 1, 0, 1)`,
		).bind(critical.id).run();

		await evaluateAlerts(env, monitorFor('lat-priority'), { status: 'up', latency_ms: 1200 }, 0, 1, '2026-06-11T00:04:00Z', [warning, critical], new Map());
		const inc = await env.DB.prepare(
			`SELECT alert_rule_id, severity FROM incidents WHERE monitor_id = 'lat-priority' AND status = 'open'`,
		).first<{ alert_rule_id: string; severity: string }>();
		expect(inc).toEqual({ alert_rule_id: critical.id, severity: 'critical' });
	});

	it('promotes an open warning incident when a critical threshold starts breaching', async () => {
		const warning = ruleFor('lat-promote');
		const critical: AlertRuleDbRow = { ...warning, id: 'lat-promote-critical', threshold: 1000, severity: 'critical' };
		await env.DB.prepare(
			`INSERT INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES (?, 'lat-promote', 'latency', 'gte', 1000, 'critical', 1, 1, 0, 1)`,
		).bind(critical.id).run();
		await env.DB.prepare(
			`INSERT INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('lat-promote-inc', 'lat-promote', 'lat-promote-rule', 'open', 'warning', '2026-06-11T00:00:00Z', 'Latency 700ms >= 500ms')`,
		).run();

		const active = new Map([['latency', { id: 'lat-promote-inc', severity: 'warning' }]]);
		await evaluateAlerts(env, monitorFor('lat-promote'), { status: 'up', latency_ms: 1200 }, 0, 2, '2026-06-11T00:05:00Z', [warning, critical], active);
		const inc = await env.DB.prepare(`SELECT alert_rule_id, severity, reason FROM incidents WHERE id = 'lat-promote-inc'`)
			.first<{ alert_rule_id: string; severity: string; reason: string }>();
		expect(inc).toEqual({ alert_rule_id: critical.id, severity: 'critical', reason: 'Latency 1200ms >= 1000ms' });
	});
});

describe('soft-deleted monitor incidents are hidden', () => {
	// A monitor removed from config.yaml is soft-deleted (enabled = 0). Its incidents must not
	// surface on any public read path, even if they are still 'open' in the DB (a disabled monitor
	// is never probed again, so the incident can't auto-resolve). Regression for issue #6.
	beforeAll(async () => {
		// Control: an enabled public monitor with an open incident — must still appear.
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('control-enabled', 'Control Live', 'http', 'external', 'public', 'https://control.example.com', 60, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('control-inc', 'control-enabled', NULL, 'open', 'critical', '2026-12-31T00:00:01Z', 'down')`,
		).run();
		// The soft-deleted monitor (enabled = 0), public, with a lingering open incident.
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('ghost-disabled', 'Ghost Disabled', 'http', 'external', 'public', 'https://ghost.example.com', 60, 0)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('ghost-inc', 'ghost-disabled', NULL, 'open', 'critical', '2026-12-31T00:00:00Z', 'down')`,
		).run();
	});

	it('excludes them from GET /api/history', async () => {
		await purgePublicCache('https://example.com/api/history', ['scope', 'month', 'page']);
		const response = await SELF.fetch('https://example.com/api/history');
		expect(response.status).toBe(200);
		const body = (await response.json()) as { incidents: Array<{ id: string; monitor_id: string }> };
		const ids = body.incidents.map((i) => i.id);
		// Both incidents have the most recent started_at, so the control lands on page 1 if shown.
		expect(ids).toContain('control-inc');
		expect(ids).not.toContain('ghost-inc');
		expect(body.incidents.some((i) => i.monitor_id === 'ghost-disabled')).toBe(false);
	});

	it('excludes them from GET /feed.xml', async () => {
		await purgePublicCache('https://example.com/feed.xml');
		const response = await SELF.fetch('https://example.com/feed.xml');
		expect(response.status).toBe(200);
		const xml = await response.text();
		expect(xml).toContain('Control Live');
		expect(xml).not.toContain('Ghost Disabled');
	});
});

describe('auth visibility filtering', () => {
	beforeAll(async () => {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
		)
			.bind('private-test', 'Private Monitor', 'http', 'external', 'private', 'https://internal.example.com', 60)
			.run();

		await env.DB.prepare(
			`INSERT OR REPLACE INTO auth_config (id, provider, team_name, aud, enabled)
			 VALUES ('default', 'cloudflare_access', 'test-team', 'test-aud-123', 1)`,
		).run();

		_invalidateAuthCache();
	});

	it('resolves auth team_name and aud env refs', async () => {
		await env.DB.prepare(
			`INSERT OR REPLACE INTO auth_config (id, provider, team_name, aud, enabled)
			 VALUES ('default', 'cloudflare_access', ?, ?, 1)`,
		)
			.bind('${CLOUDFLARE_ACCESS_TEAM_NAME}', '${CLOUDFLARE_ACCESS_AUD}')
			.run();
		_invalidateAuthCache();

		const cfg = await resolveAuthConfig({
			...env,
			CLOUDFLARE_ACCESS_TEAM_NAME: 'test-team-env',
			CLOUDFLARE_ACCESS_AUD: 'test-aud-env',
		} as Env);

		expect(cfg).toMatchObject({
			provider: 'cloudflare_access',
			team_name: 'test-team-env',
			aud: 'test-aud-env',
		});

		await env.DB.prepare(
			`INSERT OR REPLACE INTO auth_config (id, provider, team_name, aud, enabled)
			 VALUES ('default', 'cloudflare_access', 'test-team', 'test-aud-123', 1)`,
		).run();
		_invalidateAuthCache();
	});

	it('hides private monitors when no JWT header', async () => {
		const req = new IncomingRequest('http://example.com/api/status');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		const body = (await res.json()) as { monitors: Array<{ id: string }> };
		expect(body.monitors.some((m) => m.id === 'private-test')).toBe(false);
	});

	it('hides target URLs when no JWT header', async () => {
		const req = new IncomingRequest('http://example.com/api/status');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		const body = (await res.json()) as { monitors: Array<{ target: unknown }> };
		expect(body.monitors.every((m) => m.target === null)).toBe(true);
	});

	it('returns no-store for /auth/login redirect', async () => {
		const req = new IncomingRequest('http://example.com/auth/login');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(302);
		expect(res.headers.get('Location')).toBe('http://example.com/private');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
	});

	it('returns 302 for /auth/logout when auth configured', async () => {
		const req = new IncomingRequest('http://example.com/auth/logout');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(302);
		expect(res.headers.get('Location')).toBe('http://example.com/public');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(res.headers.get('Set-Cookie')).toContain('CF_Authorization=;');
	});

	it('returns no-store for root auth redirect', async () => {
		const req = new IncomingRequest('http://example.com/');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(302);
		expect(res.headers.get('Location')).toBe('http://example.com/public');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
	});

	it('returns no-store for /private even without a valid session', async () => {
		const req = new IncomingRequest('http://example.com/private');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('text/html');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
	});

	it('rejects the infrastructure usage page without a valid session', async () => {
		const req = new IncomingRequest('http://example.com/usage');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(403);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
	});

	it('edge-caches /public but forces browser revalidation (no stale anonymous page after login)', async () => {
		const req = new IncomingRequest('http://example.com/public?t=auth-cache-control');
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(200);
		// s-maxage keeps the 60s edge/CDN cache (spike protection); max-age=0, must-revalidate makes the
		// browser revalidate every navigation so a fresh login is reflected without a hard refresh.
		expect(res.headers.get('Cache-Control')).toBe('public, s-maxage=60, max-age=0, must-revalidate');
	});

	it('redirects an authenticated visitor from /public to /private', async () => {
		const jwt = await makeAccessJwt();
		const req = new IncomingRequest('http://example.com/public', { headers: { 'Cf-Access-Jwt-Assertion': jwt } });
		const ctx = createExecutionContext();
		const res = await worker.fetch(req, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(302);
		expect(res.headers.get('Location')).toBe('http://example.com/private');
		expect(res.headers.get('Cache-Control')).toBe('no-store');
	});
});

describe('maintenance windows, feed and badges', () => {
	beforeAll(async () => {
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('badge-pub', 'Badge Public', 'http', 'external', 'public', 'https://pub.example.com', 60, 1)`,
		).run();
		await env.DB.prepare(`INSERT OR IGNORE INTO monitor_state (monitor_id, status) VALUES ('badge-pub', 'up')`).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('badge-priv', 'Badge Private', 'http', 'external', 'private', 'https://priv.example.com', 60, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled, paused)
			 VALUES ('badge-paused', 'Badge Paused', 'http', 'external', 'public', 'https://paused.example.com', 60, 1, 1)`,
		).run();
		await env.DB.prepare(`INSERT OR IGNORE INTO monitor_state (monitor_id, status) VALUES ('badge-paused', 'up')`).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('badge-disabled', 'Badge Disabled', 'http', 'external', 'public', 'https://disabled.example.com', 60, 0)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled)
			 VALUES ('badge-special', 'A & "B" <test>', 'http', 'external', 'public', 'https://special.example.com', 60, 1)`,
		).run();
		await env.DB.prepare(`INSERT OR IGNORE INTO monitor_state (monitor_id, status) VALUES ('badge-special', 'up')`).run();
		// Alert rules referenced by the incidents below (incidents.alert_rule_id is a NOT NULL FK).
		await env.DB.prepare(
			`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES ('badge-pub-rule', 'badge-pub', NULL, 'eq', 0, 'critical', 1, 1, 0, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES ('badge-priv-rule', 'badge-priv', NULL, 'eq', 0, 'critical', 1, 1, 0, 1)`,
		).run();
		// A public incident (for the feed) and a private incident (must be excluded from the feed).
		await env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('feed-pub-inc', 'badge-pub', 'badge-pub-rule', 'open', 'critical', '2026-06-12T00:00:00Z', 'pub boom')`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('feed-priv-inc', 'badge-priv', 'badge-priv-rule', 'open', 'critical', '2026-06-12T00:00:00Z', 'priv secret boom')`,
		).run();
		// An active maintenance window (started in the past, ends far in the future) on the public monitor.
		await env.DB.prepare(
			`INSERT OR IGNORE INTO maintenance_windows (id, title, body, starts_at, ends_at, enabled)
			 VALUES ('db-migration', 'DB migration window', 'upgrading postgres', '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO maintenance_window_monitors (window_id, monitor_id) VALUES ('db-migration', 'badge-pub')`,
		).run();
	});

	it('serves an SVG badge for a public monitor', async () => {
		const res = await SELF.fetch('https://example.com/badge/badge-pub.svg');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('image/svg+xml');
		const svg = await res.text();
		expect(svg).toContain('<svg');
		expect(svg).toContain('operational');
		expect(svg).toContain('transform="translate(7 4) scale(0.0096)"');
		expect(svg).toContain('M316 904c-88');
	});

	it('serves an overall site badge at /badge.svg', async () => {
		const res = await SELF.fetch('https://example.com/badge.svg');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('image/svg+xml');
		const svg = await res.text();
		expect(svg).toContain('<svg');
		const escapedTitle = escapeHtml(expectedSiteTitle);
		expect(svg).toContain(escapedTitle);
		// The badge aggregates every public monitor in the DB, so assert a valid status token rather
		// than a specific one (other suites seed monitors of varying status into the shared store).
		expect(svg).toMatch(new RegExp(`aria-label="${escapeRegExp(escapedTitle)}: (operational|degraded|outage|maintenance|paused|unknown)"`));
	});

	it('honours a custom ?label= on the overall badge', async () => {
		const res = await SELF.fetch('https://example.com/badge.svg?label=My%20Service');
		expect(res.status).toBe(200);
		const svg = await res.text();
		expect(svg).toContain('My Service');
	});

	it('returns 404 for a private monitor badge (no leak)', async () => {
		const res = await SELF.fetch('https://example.com/badge/badge-priv.svg');
		expect(res.status).toBe(404);
	});

	it('returns 404 for an unknown monitor badge', async () => {
		const res = await SELF.fetch('https://example.com/badge/does-not-exist.svg');
		expect(res.status).toBe(404);
	});

	it('serves a public badges page with snippets for public monitors', async () => {
		await purgePublicCache('https://status.example.test/badges');
		const res = await SELF.fetch('https://status.example.test/badges');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('text/html');
		expect(res.headers.get('Cache-Control')).toBe('public, s-maxage=60, max-age=0, must-revalidate');
		const html = await res.text();
		expect(html).toContain('Status badges');
		expect(html).toContain('Badge Public');
		expect(html).toContain('Badge Paused');
		expect(html).toContain('paused');
		expect(html).toContain('src="/badge/badge-pub.svg"');
		expect(html).toContain('https://status.example.test/badge/badge-pub.svg');
		expect(html).toContain('![Badge Public status](https://status.example.test/badge/badge-pub.svg)');
		expect(html).toContain('&lt;img src=&quot;https://status.example.test/badge/badge-pub.svg&quot; alt=&quot;Badge Public status&quot;&gt;');
		expect(html).not.toContain('Badge Private');
		expect(html).not.toContain('Badge Disabled');
	});

	it('escapes special-character monitor names on the badges page', async () => {
		await purgePublicCache('https://status.example.test/badges');
		const res = await SELF.fetch('https://status.example.test/badges');
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain('A &amp; &quot;B&quot; &lt;test&gt;');
		expect(html).toContain('/badge/badge-special.svg');
		expect(html).toContain('label=A%20%26%20%22B%22%20%3Ctest%3E');
		expect(html).toContain('![A &amp; &quot;B&quot; &lt;test&gt; status](https://status.example.test/badge/badge-special.svg)');
		expect(html).toContain('alt=&quot;A &amp;amp; &amp;quot;B&amp;quot; &amp;lt;test&amp;gt; status&quot;');
		expect(html).not.toContain('<test>');
	});

	it('shows an empty state when there are no public badges', async () => {
		const { results: publicMonitors } = await env.DB.prepare(`SELECT id FROM monitors WHERE enabled = 1 AND visibility = 'public'`).all<{ id: string }>();
		try {
			for (const m of publicMonitors) {
				await env.DB.prepare(`UPDATE monitors SET enabled = 0 WHERE id = ?`).bind(m.id).run();
			}
			await purgePublicCache('https://example.com/badges');
			const res = await SELF.fetch('https://example.com/badges');
			expect(res.status).toBe(200);
			const html = await res.text();
			// The overall site badge always renders; only the per-monitor section is empty.
			expect(html).toContain('No per-monitor badges yet');
			expect(html).toContain('src="/badge.svg"');
			expect(html).toContain('overall site status');
		} finally {
			for (const m of publicMonitors) {
				await env.DB.prepare(`UPDATE monitors SET enabled = 1 WHERE id = ?`).bind(m.id).run();
			}
		}
	});

	it('serves an Atom feed with public incidents but not private ones', async () => {
		await purgePublicCache('https://example.com/feed.xml');
		const res = await SELF.fetch('https://example.com/feed.xml');
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toContain('application/atom+xml');
		const xml = await res.text();
		expect(xml).toContain('<feed');
		expect(xml).toContain('Badge Public');
		expect(xml).toContain('Maintenance: DB migration window');
		expect(xml).not.toContain('priv secret boom');
		expect(xml).not.toContain('Badge Private');
	});

	it('shows a maintenance banner on the public status page', async () => {
		await purgePublicCache('https://example.com/public');
		const res = await SELF.fetch('https://example.com/public');
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain('DB migration window');
		expect(html).toContain('🔧');
	});

	it('renders active incidents in a card outside the header', async () => {
		await purgePublicCache('https://example.com/public');
		const res = await SELF.fetch('https://example.com/public');
		expect(res.status).toBe(200);
		const html = await res.text();
		const header = html.slice(html.indexOf('<header>'), html.indexOf('</header>'));
		const footer = html.slice(html.indexOf('<footer>'), html.indexOf('</footer>'));
		const activeIncidents = html.slice(html.indexOf('<section class="incident-card"'), html.indexOf('<section class="section">'));
		expect(html).toContain('Active Incidents');
		expect(html).toContain('pub boom');
		expect(html).not.toContain('id="range-picker"');
		expect(html).not.toContain('data-days=');
		expect(html.indexOf('Active Incidents')).toBeGreaterThan(html.indexOf('</header>'));
		expect(header).not.toContain('pub boom');
		expect(footer).toContain('github.com/HSGiGa/heartbeatflare');
		expect(footer).toContain('heartbeatflare v');
		expect(activeIncidents).toContain('incident-line sev-critical');
		expect(activeIncidents).not.toContain('Partial Outage');
	});
});

describe('heartbeat (push) monitoring', () => {
	const TOKEN = 'beat-secret-xyz'; // matches the TEST_BEAT_TOKEN binding in vitest.config.mts

	// Distinct IPs per test isolate the per-IP rate limiter; distinct monitor ids isolate the
	// per-monitor limiter — so no test trips another's bucket.
	const beat = (id: string, token: string, ip: string, method = 'POST') =>
		SELF.fetch(`https://example.com/beat/${id}/${token}`, { method, headers: { 'CF-Connecting-IP': ip } });

	// Preferred transport: token via header, no token in the path (see src/heartbeat.ts).
	const beatHeader = (id: string, headers: Record<string, string>, ip: string) =>
		SELF.fetch(`https://example.com/beat/${id}`, { method: 'POST', headers: { 'CF-Connecting-IP': ip, ...headers } });

	const mkHeartbeat = (id: string, name: string, intervalSeconds: number) =>
		env.DB.prepare(
			`INSERT OR IGNORE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, ssl_check, heartbeat_token, enabled)
			 VALUES (?, ?, 'heartbeat', 'external', 'private', NULL, ?, 0, 'secret:TEST_BEAT_TOKEN', 1)`,
		)
			.bind(id, name, intervalSeconds)
			.run();

	beforeAll(async () => {
		await mkHeartbeat('hb-valid', 'HB Valid', 600);
		await mkHeartbeat('hb-throttle', 'HB Throttle', 600);
		await mkHeartbeat('hb-rate', 'HB Rate', 600);
		await mkHeartbeat('hb-recover', 'HB Recover', 600);
		await mkHeartbeat('hb-header', 'HB Header', 600);
		await mkHeartbeat('hb-header-alt', 'HB Header Alt', 600);
	});

	it('valid beat returns 204 and records up', async () => {
		const res = await beat('hb-valid', TOKEN, '203.0.113.10');
		expect(res.status).toBe(204);
		const st = await env.DB.prepare(`SELECT status FROM monitor_state WHERE monitor_id = 'hb-valid'`).first<{ status: string }>();
		expect(st?.status).toBe('up');
	});

	it('bad token returns 404', async () => {
		const res = await beat('hb-valid', 'wrong-token', '203.0.113.11');
		expect(res.status).toBe(404);
	});

	it('unknown monitor returns 404', async () => {
		const res = await beat('hb-nope', TOKEN, '203.0.113.12');
		expect(res.status).toBe(404);
	});

	it('non-POST returns 405 with Allow: POST', async () => {
		const res = await beat('hb-valid', TOKEN, '203.0.113.13', 'GET');
		expect(res.status).toBe(405);
		expect(res.headers.get('Allow')).toBe('POST');
	});

	it('header-form beat (Authorization: Bearer, no token in the path) returns 204', async () => {
		const res = await beatHeader('hb-header', { Authorization: `Bearer ${TOKEN}` }, '203.0.113.14');
		expect(res.status).toBe(204);
		const st = await env.DB.prepare(`SELECT status FROM monitor_state WHERE monitor_id = 'hb-header'`).first<{ status: string }>();
		expect(st?.status).toBe('up');
	});

	it('header-form beat (X-Heartbeat-Token) returns 204', async () => {
		const res = await beatHeader('hb-header-alt', { 'X-Heartbeat-Token': TOKEN }, '203.0.113.15');
		expect(res.status).toBe(204);
	});

	it('header-form beat with a bad token returns 404', async () => {
		const res = await beatHeader('hb-header', { Authorization: 'Bearer wrong-token' }, '203.0.113.16');
		expect(res.status).toBe(404);
	});

	it('path-only beat with no token anywhere returns 404', async () => {
		const res = await SELF.fetch('https://example.com/beat/hb-valid', { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.17' } });
		expect(res.status).toBe(404);
	});

	it('spam within the throttle window returns 204 without an extra sample', async () => {
		const count = async () =>
			(await env.DB.prepare(`SELECT COUNT(*) AS n FROM metric_series WHERE monitor_id = 'hb-throttle'`).first<{ n: number }>())!.n;
		const first = await beat('hb-throttle', TOKEN, '203.0.113.20');
		expect(first.status).toBe(204);
		const afterFirst = await count();
		const second = await beat('hb-throttle', TOKEN, '203.0.113.20');
		expect(second.status).toBe(204);
		expect(await count()).toBe(afterFirst); // throttled: no new metric_series row
	});

	it('rate-limited beat returns 429', async () => {
		let got429 = false;
		for (let i = 0; i < 25; i++) {
			const res = await beat('hb-rate', TOKEN, '203.0.113.30');
			if (res.status === 429) {
				got429 = true;
				break;
			}
		}
		expect(got429).toBe(true); // per-monitor limiter is 20/60s
	});

	it('a beat after a down incident resolves it (recovery)', async () => {
		await env.DB.prepare(
			`INSERT OR REPLACE INTO monitor_state (monitor_id, status, last_check_at, consecutive_failures, consecutive_successes, active_incident_id)
			 VALUES ('hb-recover', 'down', '2026-01-01T00:00:00Z', 2, 0, 'hb-rec-inc')`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
			 VALUES ('hb-rec-rule', 'hb-recover', NULL, 'eq', 0, 'critical', 1, 1, 0, 1)`,
		).run();
		await env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, monitor_id, alert_rule_id, status, severity, started_at, reason)
			 VALUES ('hb-rec-inc', 'hb-recover', 'hb-rec-rule', 'open', 'critical', '2026-01-01T00:00:00Z', 'Heartbeat missed')`,
		).run();

		const res = await beat('hb-recover', TOKEN, '203.0.113.40');
		expect(res.status).toBe(204);
		const inc = await env.DB.prepare(`SELECT status FROM incidents WHERE id = 'hb-rec-inc'`).first<{ status: string }>();
		expect(inc?.status).toBe('resolved');
		const st = await env.DB
			.prepare(`SELECT status, active_incident_id FROM monitor_state WHERE monitor_id = 'hb-recover'`)
			.first<{ status: string; active_incident_id: string | null }>();
		expect(st?.status).toBe('up');
		expect(st?.active_incident_id).toBeNull();
	});

	describe('scheduler missed-heartbeat', () => {
		// Pause probe-based monitors so handleScheduled does no outbound network during these tests.
		beforeAll(async () => {
			await env.DB.prepare(`UPDATE monitors SET paused = 1 WHERE type != 'heartbeat'`).run();
		});
		afterAll(async () => {
			await env.DB.prepare(`UPDATE monitors SET paused = 0 WHERE type != 'heartbeat'`).run();
		});

		it('marks an overdue heartbeat as down', async () => {
			await mkHeartbeat('hb-overdue', 'HB Overdue', 60);
			await env.DB.prepare(
				`INSERT OR REPLACE INTO monitor_state (monitor_id, status, last_check_at, consecutive_failures, consecutive_successes)
				 VALUES ('hb-overdue', 'up', datetime('now', '-5 minutes'), 0, 1)`,
			).run();

			await handleScheduled(env);

			const st = await env.DB
				.prepare(`SELECT status, consecutive_failures FROM monitor_state WHERE monitor_id = 'hb-overdue'`)
				.first<{ status: string; consecutive_failures: number }>();
			expect(st?.status).toBe('down');
			expect(st?.consecutive_failures).toBeGreaterThanOrEqual(1);
		});

		it('opens an incident after failure_count missed intervals', async () => {
			await mkHeartbeat('hb-incident', 'HB Incident', 60);
			await env.DB.prepare(
				`INSERT OR IGNORE INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
				 VALUES ('hb-inc-rule', 'hb-incident', NULL, 'eq', 0, 'critical', 3, 1, 0, 1)`,
			).run();
			await env.DB.prepare(
				`INSERT OR REPLACE INTO monitor_state (monitor_id, status, last_check_at, consecutive_failures, consecutive_successes)
				 VALUES ('hb-incident', 'up', datetime('now', '-5 minutes'), 0, 1)`,
			).run();

			await handleScheduled(env);

			const inc = await env.DB
				.prepare(`SELECT severity FROM incidents WHERE monitor_id = 'hb-incident' AND status = 'open'`)
				.first<{ severity: string }>();
			expect(inc).not.toBeNull();
			expect(inc?.severity).toBe('critical');
		});
	});
});

describe('scheduler internal (Workers VPC) monitors', () => {
	// A fake VPC binding injected onto env (bindings are accessed dynamically by name). fetch() backs
	// HTTP probes; connect() returns a minimal Socket for TCP probes.
	const vpcFetch = vi.fn(async () => new Response('ok', { status: 200 }));
	const vpcConnect = vi.fn(() => ({ opened: Promise.resolve(), close: () => {} }));

	beforeAll(async () => {
		(env as unknown as Record<string, unknown>).TEST_VPC = { fetch: vpcFetch, connect: vpcConnect };
		// Quiet every other monitor so handleScheduled does no real outbound network this suite.
		await env.DB.prepare(`UPDATE monitors SET paused = 1`).run();
	});
	afterAll(async () => {
		await env.DB.prepare(`DELETE FROM monitors WHERE id LIKE 'int-%'`).run();
		await env.DB.prepare(`UPDATE monitors SET paused = 0`).run();
		delete (env as unknown as Record<string, unknown>).TEST_VPC;
	});

	async function seedInternal(id: string, type: 'http' | 'tcp', target: string, binding: string | null) {
		await env.DB.prepare(
			`INSERT OR REPLACE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, ssl_check, vpc_binding, enabled, paused)
			 VALUES (?, ?, ?, 'internal', 'private', ?, 60, 0, ?, 1, 0)`,
		).bind(id, id, type, target, binding).run();
	}

	it('routes an internal HTTP monitor through the VPC binding fetch()', async () => {
		vpcFetch.mockClear();
		await seedInternal('int-http', 'http', 'http://demo.internal/health', 'TEST_VPC');

		await handleScheduled(env);

		expect(vpcFetch).toHaveBeenCalledTimes(1);
		expect(String(vpcFetch.mock.calls[0][0])).toBe('http://demo.internal/health');
		const st = await env.DB.prepare(`SELECT status FROM monitor_state WHERE monitor_id = 'int-http'`).first<{ status: string }>();
		expect(st?.status).toBe('up');
	});

	it('routes an internal TCP monitor through the VPC binding connect()', async () => {
		vpcConnect.mockClear();
		await seedInternal('int-tcp', 'tcp', '10.0.1.50:6379', 'TEST_VPC');

		await handleScheduled(env);

		expect(vpcConnect).toHaveBeenCalledTimes(1);
		expect(vpcConnect.mock.calls[0][0]).toBe('10.0.1.50:6379');
		const st = await env.DB.prepare(`SELECT status FROM monitor_state WHERE monitor_id = 'int-tcp'`).first<{ status: string }>();
		expect(st?.status).toBe('up');
	});

	it('records a down config-error result when the VPC binding is missing', async () => {
		await seedInternal('int-missing', 'http', 'http://demo.internal/', 'NOPE_BINDING');

		await handleScheduled(env);

		const st = await env.DB
			.prepare(`SELECT status FROM monitor_state WHERE monitor_id = 'int-missing'`)
			.first<{ status: string }>();
		expect(st?.status).toBe('down');
	});
});

describe('status page internal badge', () => {
	beforeAll(async () => {
		// A public-visibility internal monitor so it renders on /public. paused so no probe runs.
		await env.DB.prepare(
			`INSERT OR REPLACE INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, vpc_binding, enabled, paused)
			 VALUES ('badge-internal', 'Badge Internal', 'http', 'internal', 'public', 'http://demo.internal/health', 60, 'DEMO', 1, 1)`,
		).run();
	});
	afterAll(async () => {
		await env.DB.prepare(`DELETE FROM monitors WHERE id = 'badge-internal'`).run();
	});

	it('renders an "Internal" badge for mode: internal monitors', async () => {
		await purgePublicCache('https://example.com/public');
		const res = await SELF.fetch('https://example.com/public');
		expect(res.status).toBe(200);
		const html = await res.text();
		const row = html.slice(html.indexOf('Badge Internal'));
		const rowEnd = row.indexOf('</div></div>');
		expect(row.slice(0, rowEnd > 0 ? rowEnd : 400)).toContain('>Internal<');
	});
});
