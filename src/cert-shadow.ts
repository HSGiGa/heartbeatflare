// Shadow run of the native certificate probe (PoC, phase 2). A dedicated cron trigger — its own
// invocation, so its own CPU budget, separate from the per-minute availability tick — probes ONE
// SSL-enabled monitor per tick, round-robin, and only logs what it saw next to the value the legacy
// external-API path stored. It writes nothing to D1 and opens no incidents: its purpose is to
// validate correctness and measure production CPU (cold vs warm) before the probe replaces the
// legacy path.
import { certificateMetadata, probeCertificate } from './cert-probe';
import { log } from './log';

export const CERT_SHADOW_CRON = '*/5 * * * *';
const SHADOW_INTERVAL_MS = 5 * 60_000;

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

// Ports whose standard protocol is plaintext or negotiates TLS in-band (STARTTLS and similar), so a
// direct TLS handshake there says nothing about the service. Shadow-only heuristic until monitors get
// an explicit TLS mode (phase 3).
const NON_DIRECT_TLS_PORTS = new Set([21, 25, 53, 80, 110, 143, 587, 1883, 3306, 5432, 6379]);

/** Endpoint worth a direct-TLS shadow probe: https URLs always; tcp unless the port is a known non-direct-TLS one. */
export function shadowEndpoint(type: string, target: string | null): CertEndpoint | null {
	const endpoint = certEndpoint(type, target);
	if (!endpoint) return null;
	if (type === 'tcp' && NON_DIRECT_TLS_PORTS.has(endpoint.port)) return null;
	return endpoint;
}

function stripBrackets(host: string): string {
	return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

interface ShadowRow {
	id: string;
	type: string;
	scrape_url: string | null;
	ssl_not_after: string | null;
}

export async function handleCertShadow(env: Env, scheduledTime: number): Promise<void> {
	// Internal (VPC) monitors are out of scope: certificate probes use public networking only.
	const { results } = await env.DB.prepare(
		`SELECT m.id, m.type, m.scrape_url, ms.ssl_not_after
		 FROM monitors m
		 LEFT JOIN monitor_state ms ON ms.monitor_id = m.id
		 WHERE m.enabled = 1 AND m.paused = 0 AND COALESCE(m.ssl_check, 1) = 1
		   AND m.mode = 'external' AND m.type IN ('http', 'tcp')
		 ORDER BY m.id`,
	).all<ShadowRow>();
	const candidates = results.filter((r) => shadowEndpoint(r.type, r.scrape_url) !== null);
	if (candidates.length === 0) return;

	const row = candidates[Math.floor(scheduledTime / SHADOW_INTERVAL_MS) % candidates.length]!;
	const endpoint = shadowEndpoint(row.type, row.scrape_url)!;
	const result = await probeCertificate(endpoint);
	const base = { monitorId: row.id, endpoint: `${endpoint.hostname}:${endpoint.port}`, durationMs: result.durationMs, coldStart: result.coldStart };

	if (!result.ok) {
		log('warn', 'cert_probe.shadow', { ...base, ok: false, kind: result.kind, error: result.error });
		return;
	}
	try {
		const meta = certificateMetadata(result.der, endpoint.hostname);
		const legacy = row.ssl_not_after ? Date.parse(row.ssl_not_after) : null;
		log('info', 'cert_probe.shadow', {
			...base,
			ok: true,
			tlsVersion: result.tlsVersion,
			chainLength: result.chainLength,
			notBefore: new Date(meta.notBefore).toISOString(),
			notAfter: new Date(meta.notAfter).toISOString(),
			issuer: meta.issuer.replace(/\n/g, ', '),
			hostnameMatches: meta.hostnameMatches,
			fingerprintSha256: meta.fingerprintSha256,
			legacyNotAfter: row.ssl_not_after,
			// Positive = the live certificate outlives what the legacy external path believes.
			legacyDiffDays: legacy !== null && Number.isFinite(legacy) ? Math.round((meta.notAfter - legacy) / 86_400_000) : null,
		});
	} catch (err) {
		log('warn', 'cert_probe.shadow', { ...base, ok: false, kind: 'parse', error: err instanceof Error ? err.message : String(err) });
	}
}
