// Live smoke test against public hosts. Opt-in (network): CERT_PROBE_LIVE=1 npm test -- cert-probe-live
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { certificateMetadata, liveProbes, probeCertificate } from '../src/cert-probe';

const live = (env as unknown as Record<string, string>).CERT_PROBE_LIVE === '1';

describe.skipIf(!live)('certificate probe (live)', () => {
	for (const host of ['vpn.modem.by', 'innerica.ru', 'platform.innerica.ru', 'www.google.com', 'cloudflare.com']) {
		it(host, async () => {
			const r = await probeCertificate({ hostname: host, port: 443 });
			if (r.ok) {
				const m = certificateMetadata(r.der, host);
				console.log(host, r.tlsVersion, r.chainLength, r.durationMs + 'ms', new Date(m.notAfter).toISOString(), m.issuer.replace(/\n/g, ', '), 'match=' + m.hostnameMatches);
			} else console.log(host, 'FAIL', r.kind, r.error);
			expect(liveProbes()).toBe(0);
		}, 15_000);
	}
});
