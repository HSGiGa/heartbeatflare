// Certificate data in /api/status and on the status page (from certificate_state, not legacy columns).
import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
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

async function applyMigration(sql: string) {
	const stripped = sql
		.split('\n')
		.map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
		.join('\n');
	for (const stmt of stripped.split(';').map((s) => s.trim()).filter(Boolean)) await env.DB.prepare(stmt).run();
}

type ApiMonitor = { id: string; state: { ssl_not_after: string | null; ssl_issuer: string | null; certificate: Record<string, unknown> | null } };

beforeAll(async () => {
	for (const sql of [m01, m02, m03, m04, m05]) await applyMigration(sql as string);
	const mon = env.DB.prepare(
		`INSERT INTO monitors (id, name, type, mode, visibility, scrape_url, interval_seconds, enabled, ssl_check, ssl_edge_managed)
		 VALUES (?, ?, 'http', 'external', 'public', ?, 60, 1, ?, ?)`,
	);
	const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
	await env.DB.batch([
		mon.bind('a-valid', 'Valid', 'https://valid.example.com', 1, 0),
		mon.bind('b-stale', 'Stale', 'https://stale.example.com', 1, 0),
		mon.bind('c-edge', 'Edge', 'https://edge.example.com', 0, 1),
		mon.bind('d-off', 'Off', 'https://off.example.com', 0, 0),
		mon.bind('e-new', 'New', 'https://new.example.com', 1, 0),
		env.DB.prepare(
			`INSERT INTO certificate_state (monitor_id, hostname, port, sni, not_before, not_after, issuer, certificate_status, probe_status, hostname_matches, last_success_at, monitoring_since)
			 VALUES ('a-valid', 'valid.example.com', 443, 'valid.example.com', '2026-11-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z', 'C=US, O=Let''s Encrypt, CN=YE1', 'VALID', 'OK', 1, ?, ?)`,
		).bind(new Date().toISOString(), new Date().toISOString()),
		env.DB.prepare(
			`INSERT INTO certificate_state (monitor_id, hostname, port, sni, not_before, not_after, issuer, certificate_status, probe_status, hostname_matches, monitoring_since)
			 VALUES ('b-stale', 'stale.example.com', 443, 'stale.example.com', '2026-09-01T00:00:00.000Z', ?, 'X', 'WARNING', 'STALE', 0, ?)`,
		).bind(soon, new Date().toISOString()),
		// Leftover row from when SSL was on: must not leak once checks are off.
		env.DB.prepare(
			`INSERT INTO certificate_state (monitor_id, hostname, port, sni, not_after, certificate_status, probe_status, monitoring_since)
			 VALUES ('d-off', 'off.example.com', 443, 'off.example.com', '2027-01-01T00:00:00.000Z', 'VALID', 'OK', ?)`,
		).bind(new Date().toISOString()),
	]);
});

describe('certificate data in /api/status and on the status page', () => {
	it('/api/status exposes the confirmed certificate under state (legacy keys kept) and hides the endpoint publicly', async () => {
		const body = (await (await SELF.fetch('https://example.com/api/status')).json()) as { monitors: ApiMonitor[] };
		const by = Object.fromEntries(body.monitors.map((m) => [m.id, m.state]));
		expect(by['a-valid']).toMatchObject({
			ssl_not_after: '2027-02-01T00:00:00.000Z',
			ssl_issuer: "C=US, O=Let's Encrypt, CN=YE1",
			certificate: { mode: 'direct-tls', status: 'VALID', probe_status: 'OK', hostname_matches: true, endpoint: null },
		});
		expect(by['b-stale']!.certificate).toMatchObject({ status: 'WARNING', probe_status: 'STALE', hostname_matches: false });
		expect(by['c-edge']!.certificate).toEqual({ mode: 'edge-managed' });
		expect(by['d-off']).toMatchObject({ ssl_not_after: null, ssl_issuer: null, certificate: null });
		expect(by['e-new']!.certificate).toMatchObject({ mode: 'direct-tls', status: 'UNKNOWN', not_after: null });
	});

	it('status page badges reflect certificate state', async () => {
		const html = await (await SELF.fetch('https://example.com/public')).text();
		expect(html).toMatch(/🔒 cert \d+d</);
		expect(html).toContain('🔒 cert stale ⚠ name mismatch');
		expect(html).toContain('🔒 edge-managed');
		expect(html).toContain('🔒 cert unknown');
	});
});
