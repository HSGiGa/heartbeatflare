// Native TLS certificate probe. Opens a raw TCP socket (cloudflare:sockets, secureTransport 'off')
// and lets rustls — compiled to Wasm in crates/certificate-probe — run the client side of the
// handshake until the server's leaf certificate arrives. Before that point the client sends only
// what rustls needs to get the certificate: ClientHello (a second one after a HelloRetryRequest)
// and, in TLS 1.3, the middlebox-compatibility ChangeCipherSpec. After capture it sends nothing —
// no ClientKeyExchange, no Finished, no alert, no application data — and the socket is closed.
//
// The certificate is *observed*, not verified: no chain or signature check is done, so expired,
// self-signed and mismatched certificates are reported as they are. This module never exposes a TLS
// channel — only the certificate DER and a few handshake facts.
import { connect } from 'cloudflare:sockets';
import { X509Certificate, createHash } from 'node:crypto';
import probeModule from './wasm/certificate-probe.wasm';

const STATE_HANDSHAKING = 0;
const STATE_CAPTURED = 1;

/** Budget to open the TCP connection, then separately to receive the certificate. */
export const CERT_PROBE_CONNECT_TIMEOUT_MS = 5_000;
export const CERT_PROBE_HANDSHAKE_TIMEOUT_MS = 5_000;

interface ProbeExports {
	memory: WebAssembly.Memory;
	_initialize(): void;
	cp_alloc(len: number): number;
	cp_dealloc(ptr: number, len: number): void;
	cp_new(ptr: number, len: number): number;
	cp_feed(h: number, ptr: number, len: number): number;
	cp_eof(h: number): number;
	cp_pull(h: number): number;
	cp_buf(h: number): number;
	cp_cert(h: number): number;
	cp_error(h: number): number;
	cp_version(h: number): number;
	cp_chain_len(h: number): number;
	cp_drop(h: number): void;
	cp_live(): number;
}

export type CertProbeFailure = 'invalid_target' | 'connect' | 'connect_timeout' | 'handshake_timeout' | 'handshake' | 'closed' | 'internal';

export type CertProbeResult =
	| { ok: true; der: Uint8Array; tlsVersion: '1.2' | '1.3'; chainLength: number; durationMs: number; coldStart: boolean }
	| { ok: false; kind: CertProbeFailure; error: string; durationMs: number; coldStart: boolean };

// One instance per isolate, created on first use. A trap (a bug, not a TLS error) drops it so the
// next probe starts fresh.
let instance: ProbeExports | null = null;

class WasiExit extends Error {}

function load(): ProbeExports {
	if (instance) return instance;
	let memory: WebAssembly.Memory | undefined;
	const view = () => new DataView(memory!.buffer);
	// The six WASI calls rustls/ring/std need on wasm32-wasip1. Randomness and the clock are real;
	// environment is empty, stdout/stderr are discarded, exit traps.
	const wasi = {
		random_get(ptr: number, len: number): number {
			const bytes = new Uint8Array(memory!.buffer, ptr, len);
			for (let off = 0; off < len; off += 65_536) crypto.getRandomValues(bytes.subarray(off, Math.min(len, off + 65_536)));
			return 0;
		},
		clock_time_get(_id: number, _precision: bigint, out: number): number {
			view().setBigUint64(out, BigInt(Date.now()) * 1_000_000n, true);
			return 0;
		},
		environ_sizes_get(countPtr: number, sizePtr: number): number {
			view().setUint32(countPtr, 0, true);
			view().setUint32(sizePtr, 0, true);
			return 0;
		},
		environ_get(): number {
			return 0;
		},
		fd_write(_fd: number, iovs: number, iovsLen: number, written: number): number {
			const dv = view();
			let total = 0;
			for (let i = 0; i < iovsLen; i++) total += dv.getUint32(iovs + i * 8 + 4, true);
			dv.setUint32(written, total, true);
			return 0;
		},
		proc_exit(code: number): never {
			throw new WasiExit(`certificate-probe exited with ${code}`);
		},
	};
	const inst = new WebAssembly.Instance(probeModule, { wasi_snapshot_preview1: wasi });
	const exports = inst.exports as unknown as ProbeExports;
	memory = exports.memory;
	exports._initialize();
	instance = exports;
	return exports;
}

function copyIn(w: ProbeExports, bytes: Uint8Array): number {
	const ptr = w.cp_alloc(bytes.length);
	new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes);
	return ptr;
}

// Copies `len` bytes at cp_buf(h) out of Wasm memory (the view dies on the next memory growth).
function copyOut(w: ProbeExports, h: number, len: number): Uint8Array {
	if (len === 0) return new Uint8Array(0);
	return new Uint8Array(w.memory.buffer, w.cp_buf(h), len).slice();
}

function feed(w: ProbeExports, h: number, chunk: Uint8Array): number {
	const ptr = copyIn(w, chunk);
	try {
		return w.cp_feed(h, ptr, chunk.length);
	} finally {
		w.cp_dealloc(ptr, chunk.length);
	}
}

export interface CertProbeTarget {
	hostname: string;
	port: number;
	/** TLS server name to send; defaults to hostname. */
	sni?: string;
}

export type Connector = (address: { hostname: string; port: number }, options: SocketOptions) => Socket;

/** Retrieves the leaf certificate presented by host:port. Never throws. */
export async function probeCertificate(
	target: CertProbeTarget,
	opts: { connectTimeoutMs?: number; handshakeTimeoutMs?: number; connector?: Connector } = {},
): Promise<CertProbeResult> {
	const started = Date.now();
	const elapsed = () => Date.now() - started;
	const sni = target.sni ?? target.hostname;
	// Whether this probe instantiated the Wasm module (first use in this isolate) — lets production
	// CPU metrics be split into cold and warm invocations.
	const coldStart = instance === null;
	if (!target.hostname || !Number.isInteger(target.port) || target.port <= 0 || target.port > 65_535) {
		return { ok: false, kind: 'invalid_target', error: `invalid target ${target.hostname}:${target.port}`, durationMs: 0, coldStart };
	}

	let w: ProbeExports;
	let h = 0;
	try {
		w = load();
		const sniBytes = new TextEncoder().encode(sni);
		const ptr = copyIn(w, sniBytes);
		try {
			h = w.cp_new(ptr, sniBytes.length);
		} finally {
			w.cp_dealloc(ptr, sniBytes.length);
		}
	} catch (err) {
		instance = null;
		return { ok: false, kind: 'internal', error: errText(err), durationMs: elapsed(), coldStart };
	}
	if (h === 0) {
		return { ok: false, kind: 'invalid_target', error: `invalid TLS server name "${sni}"`, durationMs: elapsed(), coldStart };
	}

	const connector: Connector = opts.connector ?? connect;
	let socket: Socket | undefined;
	const timers: ReturnType<typeof setTimeout>[] = [];
	const deadline = (ms: number) =>
		new Promise<'timeout'>((resolve) => {
			timers.push(setTimeout(() => resolve('timeout'), ms));
		});

	try {
		socket = connector({ hostname: target.hostname, port: target.port }, { secureTransport: 'off', allowHalfOpen: false });
		socket.closed.catch(() => {});
		// Promises left pending when the timeout wins reject once the socket closes; mark them handled.
		const openedP = socket.opened.then(() => 'open' as const);
		openedP.catch(() => {});
		const opened = await Promise.race([openedP, deadline(opts.connectTimeoutMs ?? CERT_PROBE_CONNECT_TIMEOUT_MS)]);
		if (opened === 'timeout') return { ok: false, kind: 'connect_timeout', error: 'connect timed out', durationMs: elapsed(), coldStart };
		// The handshake gets its own budget, counted from the moment the connection is open.
		const timeout = deadline(opts.handshakeTimeoutMs ?? CERT_PROBE_HANDSHAKE_TIMEOUT_MS);

		const writer = socket.writable.getWriter();
		const reader = socket.readable.getReader();
		writer.closed.catch(() => {});
		reader.closed.catch(() => {});
		let state = STATE_HANDSHAKING;
		while (state === STATE_HANDSHAKING) {
			const out = copyOut(w, h, w.cp_pull(h));
			if (out.length > 0) {
				// A stalled writable must not outlive the deadline either.
				const writeP = writer.write(out).then(() => 'written' as const);
				writeP.catch(() => {});
				if ((await Promise.race([writeP, timeout])) === 'timeout') {
					return { ok: false, kind: 'handshake_timeout', error: 'handshake write timed out', durationMs: elapsed(), coldStart };
				}
			}
			const readP = reader.read();
			readP.catch(() => {});
			const next = await Promise.race([readP, timeout]);
			if (next === 'timeout') return { ok: false, kind: 'handshake_timeout', error: 'handshake timed out', durationMs: elapsed(), coldStart };
			if (next.done) {
				state = w.cp_eof(h);
				break;
			}
			state = feed(w, h, next.value);
		}

		if (state === STATE_CAPTURED) {
			const der = copyOut(w, h, w.cp_cert(h));
			const version = w.cp_version(h);
			return {
				ok: true,
				der,
				tlsVersion: version === 0x0304 ? '1.3' : '1.2',
				chainLength: w.cp_chain_len(h),
				durationMs: elapsed(),
				coldStart,
			};
		}
		const error = new TextDecoder().decode(copyOut(w, h, w.cp_error(h)));
		return { ok: false, kind: error === 'connection closed during handshake' ? 'closed' : 'handshake', error, durationMs: elapsed(), coldStart };
	} catch (err) {
		if (err instanceof WebAssembly.RuntimeError || err instanceof WasiExit) {
			instance = null;
			return { ok: false, kind: 'internal', error: errText(err), durationMs: elapsed(), coldStart };
		}
		return { ok: false, kind: 'connect', error: errText(err), durationMs: elapsed(), coldStart };
	} finally {
		for (const t of timers) clearTimeout(t);
		if (instance === w) w.cp_drop(h);
		// Closing with a read still pending (timeout path) makes workerd log an internal
		// "Stream was cancelled" rejection that user code cannot observe; it is harmless.
		await socket?.close().catch(() => {});
	}
}

/** Number of probes alive in the current Wasm instance — for leak tests. */
export function liveProbes(): number {
	return instance ? instance.cp_live() : 0;
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export interface CertificateMetadata {
	notBefore: number;
	notAfter: number;
	issuer: string;
	subject: string;
	serialNumber: string;
	fingerprintSha256: string;
	subjectAltName: string[];
	hostnameMatches: boolean;
}

/** Parses a leaf certificate DER via node:crypto X509Certificate. Throws on malformed input. */
export function certificateMetadata(der: Uint8Array, hostname: string): CertificateMetadata {
	const cert = new X509Certificate(der);
	const notBefore = Date.parse(cert.validFrom);
	const notAfter = Date.parse(cert.validTo);
	if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) {
		throw new Error(`unparseable validity: ${cert.validFrom} – ${cert.validTo}`);
	}
	return {
		notBefore,
		notAfter,
		issuer: cert.issuer,
		subject: cert.subject,
		serialNumber: cert.serialNumber,
		fingerprintSha256: createHash('sha256').update(der).digest('hex'),
		subjectAltName: (cert.subjectAltName ?? '').split(', ').filter(Boolean),
		hostnameMatches: isIpLiteral(hostname) ? cert.checkIP(hostname) !== undefined : cert.checkHost(hostname) !== undefined,
	};
}

function isIpLiteral(host: string): boolean {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}
