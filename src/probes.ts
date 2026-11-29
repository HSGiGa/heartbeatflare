// Probe implementations: HTTP (fetch), TCP (cloudflare:sockets), DNS (DoH). Certificate expiry is
// monitored separately by the native TLS probe (cert-probe.ts / cert-monitor.ts) — the
// authoritative up/down signal is always the HTTP/TCP check itself.
import { connect } from 'cloudflare:sockets';
import type { ProbeResult } from './types';

// Stable, non-secret identifier sent on every HTTP probe — for observability and WAF/log
// identification only, NOT a security control. Hardcoded (not derived from package.json) so it
// stays constant across patch releases and never breaks WAF rules that match on it.
export const PROBE_USER_AGENT = 'heartbeatflare/1.0';

// Merges any per-monitor custom headers with the default User-Agent. The default is applied last
// via Headers.set so config can never override it (case-insensitive: a custom `user-agent` loses).
export function buildProbeHeaders(custom?: Record<string, string>): Headers {
	const headers = new Headers(custom ?? {});
	headers.set('User-Agent', PROBE_USER_AGENT);
	return headers;
}

// Cap on how much of the response body we read for body_match: an 8 KB search window. Health
// endpoints are tiny; this bounds cost/memory on a misconfigured or hostile target.
const BODY_MATCH_MAX_BYTES = 8192;

// Decides whether an HTTP status code counts as healthy for a monitor. `spec` is the stored
// expected_status (already normalized at import); null → default 200-399 (2xx and 3xx healthy).
// Supported forms: "NNN", "NNN-MMM", "Nxx", or a JSON list "[200,301]".
export function statusMatches(code: number, spec: string | null | undefined): boolean {
	if (spec == null || spec === '') return code >= 200 && code <= 399;
	const trimmed = spec.trim();
	// JSON list of exact codes, e.g. "[200,301]"
	if (trimmed.startsWith('[')) {
		try {
			const list = JSON.parse(trimmed) as unknown;
			if (Array.isArray(list)) return list.some((c) => Number(c) === code);
		} catch {
			return false;
		}
		return false;
	}
	// "Nxx" class, e.g. "2xx" → 200-299
	const classMatch = trimmed.match(/^([1-5])xx$/i);
	if (classMatch) {
		const base = Number(classMatch[1]) * 100;
		return code >= base && code <= base + 99;
	}
	// "NNN-MMM" inclusive range
	const rangeMatch = trimmed.match(/^(\d{3})-(\d{3})$/);
	if (rangeMatch) {
		return code >= Number(rangeMatch[1]) && code <= Number(rangeMatch[2]);
	}
	// "NNN" exact
	if (/^\d{3}$/.test(trimmed)) return code === Number(trimmed);
	return false;
}

// Reads up to BODY_MATCH_MAX_BYTES of the response body as UTF-8 and reports whether `needle` is
// present. Bounded via the stream reader so a huge/streaming body can't blow the memory/CPU budget.
async function bodyContains(res: Response, needle: string): Promise<boolean> {
	// A null body is an empty response (no stream to read) — nothing can match. Never fall back to
	// res.text(), which would read the whole body into memory and defeat the BODY_MATCH_MAX_BYTES cap.
	if (!res.body) return false;
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let bytes = 0;
	try {
		while (bytes < BODY_MATCH_MAX_BYTES) {
			const { done, value } = await reader.read();
			if (done) break;
			const remaining = BODY_MATCH_MAX_BYTES - bytes;
			const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
			bytes += chunk.byteLength;
			buffer += decoder.decode(chunk, { stream: true });
			if (buffer.includes(needle)) return true;
		}
		buffer += decoder.decode();
		return buffer.includes(needle);
	} finally {
		await reader.cancel().catch(() => {});
	}
}

// `fetcher` defaults to global fetch (public networking). mode: internal monitors pass a Workers VPC
// binding's fetch (env.BINDING.fetch) to reach a private target — same signature, same probe logic.
export async function httpCheck(
	url: string,
	sslCheck: boolean,
	custom?: Record<string, string>,
	fetcher: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> = fetch,
	expectedStatus?: string | null,
	bodyMatch?: string | null,
): Promise<ProbeResult> {
	const start = Date.now();
	try {
		const res = await fetcher(url, {
			headers: buildProbeHeaders(custom),
			redirect: 'manual',
			signal: AbortSignal.timeout(10_000),
		});
		const latency_ms = Date.now() - start;
		if (!statusMatches(res.status, expectedStatus)) {
			return { status: 'down', latency_ms, error: `HTTP ${res.status}` };
		}
		// Body assertion: only read the body when a match string is configured.
		if (bodyMatch) {
			const matched = await bodyContains(res, bodyMatch);
			if (!matched) return { status: 'down', latency_ms, error: 'body match failed' };
		}
		return { status: 'up', latency_ms };
	} catch (err) {
		const latency_ms = Date.now() - start;
		const msg = err instanceof Error ? err.message : String(err);
		const isSsl = sslCheck && /ssl|certificate|tls/i.test(msg);
		return { status: 'down', latency_ms, ssl_error: isSsl || undefined, error: msg };
	}
}

function parseTcpTarget(target: string): { hostname: string; port: number } {
	const normalized = target.startsWith('tcp://') ? target : `tcp://${target}`;
	const url = new URL(normalized);
	const port = Number(url.port);
	if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
		throw new Error(`Invalid TCP target: ${target}`);
	}
	return { hostname: url.hostname, port };
}

function parseDnsTarget(target: string): { hostname: string; recordType: string } {
	const [hostname, recordType = 'A'] = target.split('/');
	if (!hostname) throw new Error(`Invalid DNS target: ${target}`);
	return { hostname, recordType: recordType.toUpperCase() };
}

export async function dnsCheck(target: string): Promise<ProbeResult> {
	const start = Date.now();
	try {
		const { hostname, recordType } = parseDnsTarget(target);
		const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${recordType}`;
		const res = await fetch(url, {
			headers: { Accept: 'application/dns-json' },
			signal: AbortSignal.timeout(10_000),
		});
		const latency_ms = Date.now() - start;
		if (!res.ok) return { status: 'down', latency_ms, error: `DoH HTTP ${res.status}` };
		const body = (await res.json()) as { Status: number; Answer?: unknown[] };
		if (body.Status === 0 && body.Answer?.length) return { status: 'up', latency_ms };
		return { status: 'down', latency_ms, error: `DNS status ${body.Status}` };
	} catch (err) {
		return { status: 'down', latency_ms: Date.now() - start, error: err instanceof Error ? err.message : String(err) };
	}
}

// `connector` defaults to cloudflare:sockets connect (public networking). mode: internal monitors
// pass a Workers VPC binding's connect; the binding takes a "host:port" string, so the scheduler
// wraps it to this {hostname,port} signature.
export async function tcpCheck(
	target: string,
	connector: (address: { hostname: string; port: number }) => Socket = connect,
): Promise<ProbeResult> {
	const start = Date.now();
	let socket: Socket | undefined;
	try {
		const { hostname, port } = parseTcpTarget(target);
		socket = connector({ hostname, port });
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			socket.opened,
			new Promise<never>((_, reject) => {
				timeoutId = setTimeout(() => reject(new Error('TCP connect timeout')), 10_000);
			}),
		]).finally(() => clearTimeout(timeoutId ?? null));
		const latency_ms = Date.now() - start;
		return { status: 'up', latency_ms, tcp_connect_ms: latency_ms };
	} catch (err) {
		const latency_ms = Date.now() - start;
		return {
			status: 'down',
			latency_ms,
			tcp_connect_ms: latency_ms,
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		socket?.close();
	}
}
