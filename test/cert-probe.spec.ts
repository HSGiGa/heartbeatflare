// Native certificate probe (crates/certificate-probe via src/cert-probe.ts) against local TLS servers
// started by test/tls-servers.global.ts. Every probe must capture the leaf without completing the
// handshake or sending application data, and must free its Wasm-side state.
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { certificateMetadata, liveProbes, probeCertificate, type CertProbeResult } from '../src/cert-probe';
import { certEndpoint } from '../src/cert-monitor';

const ports = inject('tlsPorts');
const HOST = '127.0.0.1';

async function stats(path = '/'): Promise<{ secureConnections: number; appBytes: number; fragmentSetupFailures: number }> {
	return (await fetch(`http://${HOST}:${ports.control}${path}`)).json();
}

function expectOk(r: CertProbeResult): asserts r is Extract<CertProbeResult, { ok: true }> {
	if (!r.ok) throw new Error(`probe failed: ${r.kind}: ${r.error}`);
}

beforeEach(async () => {
	await stats('/reset');
});

afterEach(async () => {
	expect(liveProbes()).toBe(0);
	// Give the servers a beat to register anything the probe might (wrongly) have sent.
	await new Promise((r) => setTimeout(r, 50));
	expect(await stats()).toEqual({ secureConnections: 0, appBytes: 0, fragmentSetupFailures: 0 });
});

describe('certificate probe: protocol versions', () => {
	it('captures over a TLS 1.2-only server', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.tls12, sni: 'rsa.test' });
		expectOk(r);
		expect(r.tlsVersion).toBe('1.2');
		expect(certificateMetadata(r.der, 'rsa.test').subjectAltName).toEqual(['DNS:rsa.test']);
	});

	it('captures over a TLS 1.3-only server', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.tls13, sni: 'rsa.test' });
		expectOk(r);
		expect(r.tlsVersion).toBe('1.3');
	});

	it('prefers TLS 1.3 when the server supports both', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.both, sni: 'rsa.test' });
		expectOk(r);
		expect(r.tlsVersion).toBe('1.3');
	});
});

describe('certificate probe: certificates', () => {
	for (const port of ['tls12', 'tls13'] as const) {
		it(`ECDSA leaf (${port})`, async () => {
			const r = await probeCertificate({ hostname: HOST, port: ports[port], sni: 'ecdsa.test' });
			expectOk(r);
			expect(certificateMetadata(r.der, 'ecdsa.test').subject).toContain('CN=ecdsa.test');
		});

		it(`expired self-signed leaf is reported, not rejected (${port})`, async () => {
			const r = await probeCertificate({ hostname: HOST, port: ports[port], sni: 'expired.test' });
			expectOk(r);
			const m = certificateMetadata(r.der, 'expired.test');
			expect(new Date(m.notAfter).toISOString()).toBe('2021-01-01T00:00:00.000Z');
			expect(new Date(m.notBefore).toISOString()).toBe('2020-01-01T00:00:00.000Z');
			expect(m.hostnameMatches).toBe(true);
		});

		it(`multi-certificate chain: returns the leaf, counts the chain (${port})`, async () => {
			const r = await probeCertificate({ hostname: HOST, port: ports[port], sni: 'chain.test' });
			expectOk(r);
			expect(r.chainLength).toBe(2);
			const m = certificateMetadata(r.der, 'chain.test');
			expect(m.subject).toContain('CN=chain.test');
			expect(m.issuer).toContain('CN=HeartbeatFlare Test CA');
			expect(m.serialNumber.toUpperCase()).toBe('1092');
			expect(m.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
		});
	}

	it('SNI selects the virtual host certificate', async () => {
		const a = await probeCertificate({ hostname: HOST, port: ports.both, sni: 'rsa.test' });
		const b = await probeCertificate({ hostname: HOST, port: ports.both, sni: 'chain.test' });
		expectOk(a);
		expectOk(b);
		expect(certificateMetadata(a.der, 'rsa.test').fingerprintSha256).not.toBe(certificateMetadata(b.der, 'chain.test').fingerprintSha256);
	});

	it('hostname mismatch is reported separately', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.both, sni: 'unknown.test' });
		expectOk(r); // server falls back to its default (rsa.test) certificate
		expect(certificateMetadata(r.der, 'unknown.test').hostnameMatches).toBe(false);
	});

	for (const port of ['fragmented12', 'fragmented13'] as const) {
		it(`reassembles a certificate split across small TLS records (${port})`, async () => {
			const r = await probeCertificate({ hostname: HOST, port: ports[port], sni: 'chain.test' });
			expectOk(r);
			expect(r.chainLength).toBe(2);
			// The server caps records at 512 bytes (setter success is asserted in afterEach). The leaf
			// alone exceeds that, so the Certificate message (leaf + CA) necessarily spans several records.
			expect(r.der.length).toBeGreaterThan(512);
		});
	}
});

describe('certificate probe: failures', () => {
	it('non-TLS endpoint is a handshake failure', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.plain });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(['handshake', 'closed']).toContain(r.kind);
	});

	it('refused connection', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.refused });
		expect(r.ok).toBe(false);
		if (!r.ok) expect(['connect', 'closed']).toContain(r.kind);
	});

	it('silent server times out', async () => {
		const r = await probeCertificate({ hostname: HOST, port: ports.silent }, { handshakeTimeoutMs: 300 });
		expect(r).toMatchObject({ ok: false, kind: 'handshake_timeout', error: 'handshake timed out' });
	});

	it('a stalled socket write still honours the deadline', async () => {
		// Fake socket: opens, but its writable never accepts the ClientHello and nothing is ever read.
		const never = new Promise<never>(() => {});
		const fake = {
			opened: Promise.resolve({}),
			closed: never,
			writable: new WritableStream({ write: () => never }),
			readable: new ReadableStream(),
			close: async () => {},
		} as unknown as Socket;
		const r = await probeCertificate({ hostname: 'stall.test', port: 443 }, { handshakeTimeoutMs: 200, connector: () => fake });
		expect(r).toMatchObject({ ok: false, kind: 'handshake_timeout', error: 'handshake write timed out' });
	});

	it('invalid targets are rejected before connecting', async () => {
		expect(await probeCertificate({ hostname: HOST, port: 0 })).toMatchObject({ ok: false, kind: 'invalid_target' });
		expect(await probeCertificate({ hostname: HOST, port: ports.both, sni: 'bad name!' })).toMatchObject({ ok: false, kind: 'invalid_target' });
	});

	it('many probes in one isolate leak no Wasm state', async () => {
		for (let i = 0; i < 20; i++) {
			const r = await probeCertificate({ hostname: HOST, port: i % 2 ? ports.tls12 : ports.plain, sni: 'rsa.test' });
			expect(typeof r.ok).toBe('boolean');
		}
		expect(liveProbes()).toBe(0);
	});
});

describe('certEndpoint', () => {
	it('keeps the real port', () => {
		expect(certEndpoint('http', 'https://example.com/health')).toEqual({ hostname: 'example.com', port: 443 });
		expect(certEndpoint('http', 'https://example.com:8443/')).toEqual({ hostname: 'example.com', port: 8443 });
		expect(certEndpoint('tcp', 'mqtt.example.com:8883')).toEqual({ hostname: 'mqtt.example.com', port: 8883 });
		expect(certEndpoint('tcp', 'tcp://video.example.com:1936')).toEqual({ hostname: 'video.example.com', port: 1936 });
		expect(certEndpoint('tcp', '[2001:db8::1]:8883')).toEqual({ hostname: '2001:db8::1', port: 8883 });
	});

	it('has no endpoint for plain http, dns or malformed targets', () => {
		expect(certEndpoint('http', 'http://example.com')).toBeNull();
		expect(certEndpoint('dns', 'example.com/A')).toBeNull();
		expect(certEndpoint('tcp', 'example.com')).toBeNull();
		expect(certEndpoint('http', 'not a url')).toBeNull();
		expect(certEndpoint('tcp', null)).toBeNull();
	});

});
