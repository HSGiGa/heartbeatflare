// Certificate-check settings for a monitor (1.4.0 semantics), as pure functions shared by the importer
// and tests.
//
//   type http, https:// target  → ssl defaults ON (port from the URL)
//   type http, http:// target   → never (no TLS)
//   type tcp                    → ssl defaults OFF; `ssl: true` means the port speaks TLS directly
//                                  (STARTTLS-style protocols are not supported)
//   `ssl: edge`                 → certificate managed by a proxy/CDN edge (e.g. Cloudflare-proxied
//                                  hosts, unreachable from Worker sockets): not probed, no alerts,
//                                  shown as "edge-managed"
//   dns, heartbeat, mode: internal → never

export type SslSetting = boolean | 'edge' | undefined;

export interface SslMonitorInput {
	name: string;
	type: string;
	mode: string;
	ssl?: SslSetting;
	ssl_sni?: string;
	target?: string;
}

export interface SslSettings {
	/** monitors.ssl_check: 1 = probe the certificate. */
	sslCheck: 0 | 1;
	/** monitors.ssl_edge_managed. */
	edgeManaged: 0 | 1;
	/** monitors.ssl_sni (NULL = target host). */
	sni: string | null;
	/** One-line notice for the import log when 1.4.0 changed this monitor's behaviour. */
	notice?: string;
}

const HOSTNAME = /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/;

export function resolveSslSettings(monitor: SslMonitorInput): SslSettings {
	const { ssl } = monitor;
	if (ssl !== undefined && ssl !== true && ssl !== false && ssl !== 'edge') {
		throw new Error(`Monitor "${monitor.name}": ssl must be true, false or "edge"`);
	}
	const probeable = (monitor.type === 'http' || monitor.type === 'tcp') && monitor.mode !== 'internal';
	if (ssl === 'edge' && !probeable) {
		throw new Error(`Monitor "${monitor.name}": ssl: edge is only valid on external http/tcp monitors`);
	}
	if (monitor.ssl_sni !== undefined && (typeof monitor.ssl_sni !== 'string' || !HOSTNAME.test(monitor.ssl_sni))) {
		throw new Error(`Monitor "${monitor.name}": ssl_sni must be a DNS hostname`);
	}

	if (ssl === 'edge') return { sslCheck: 0, edgeManaged: 1, sni: null };
	if (!probeable) return { sslCheck: 0, edgeManaged: 0, sni: null };

	let sslCheck: 0 | 1 = 0;
	let notice: string | undefined;
	if (monitor.type === 'http') {
		const https = /^https:\/\//i.test(monitor.target ?? '');
		if (ssl === true && !https) throw new Error(`Monitor "${monitor.name}": ssl: true needs an https:// target`);
		sslCheck = https && ssl !== false ? 1 : 0;
	} else {
		sslCheck = ssl === true ? 1 : 0;
		if (ssl === undefined) {
			notice = `Monitor "${monitor.name}": tcp certificate checks are off by default since 1.4.0 — set ssl: true if this port speaks TLS directly`;
		}
	}
	if (monitor.ssl_sni !== undefined && sslCheck === 0) {
		throw new Error(`Monitor "${monitor.name}": ssl_sni is set but certificate checks are off for this monitor`);
	}
	return { sslCheck, edgeManaged: 0, sni: sslCheck ? (monitor.ssl_sni ?? null) : null, notice };
}

export interface SslRuleInput {
	severity: string;
	threshold: number;
}

/**
 * Explicit `ssl_expiry < N` rules: when both severities are configured, the warning threshold must
 * be larger than the critical one (otherwise warning could never fire before critical).
 */
export function validateSslRules(monitorName: string, rules: SslRuleInput[]): { hasWarning: boolean; hasCritical: boolean } {
	const critical = rules.filter((r) => r.severity === 'critical');
	const warning = rules.filter((r) => r.severity !== 'critical');
	if (critical.length > 0 && warning.length > 0) {
		const maxCritical = Math.max(...critical.map((r) => r.threshold));
		const minWarning = Math.min(...warning.map((r) => r.threshold));
		if (minWarning <= maxCritical) {
			throw new Error(`Monitor "${monitorName}": ssl_expiry warning threshold (${minWarning}d) must be greater than the critical one (${maxCritical}d)`);
		}
	}
	return { hasWarning: warning.length > 0, hasCritical: critical.length > 0 };
}
