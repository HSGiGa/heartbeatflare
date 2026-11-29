// 1.4.0 certificate-check settings derived from config (scripts/lib/ssl-config.ts).
import { describe, expect, it } from 'vitest';
import { resolveSslSettings, validateSslRules } from '../scripts/lib/ssl-config';

const m = (over: Record<string, unknown>) => ({ name: 'M', type: 'http', mode: 'external', target: 'https://example.com', ...over });

describe('resolveSslSettings', () => {
	it('https targets are checked by default; plain http never', () => {
		expect(resolveSslSettings(m({}))).toEqual({ sslCheck: 1, edgeManaged: 0, sni: null, notice: undefined });
		expect(resolveSslSettings(m({ ssl: false })).sslCheck).toBe(0);
		expect(resolveSslSettings(m({ target: 'http://example.com' })).sslCheck).toBe(0);
		expect(() => resolveSslSettings(m({ target: 'http://example.com', ssl: true }))).toThrow(/https/);
	});

	it('tcp is off by default (with a notice) and on only with ssl: true', () => {
		const def = resolveSslSettings(m({ type: 'tcp', target: 'mqtt.example.com:8883' }));
		expect(def.sslCheck).toBe(0);
		expect(def.notice).toMatch(/off by default since 1\.4\.0/);
		expect(resolveSslSettings(m({ type: 'tcp', target: 'mqtt.example.com:8883', ssl: true, ssl_sni: 'mqtt.example.com' }))).toEqual({
			sslCheck: 1,
			edgeManaged: 0,
			sni: 'mqtt.example.com',
			notice: undefined,
		});
	});

	it('ssl: edge marks the certificate edge-managed and is never probed', () => {
		expect(resolveSslSettings(m({ ssl: 'edge' }))).toEqual({ sslCheck: 0, edgeManaged: 1, sni: null });
		expect(() => resolveSslSettings(m({ type: 'dns', ssl: 'edge' }))).toThrow(/edge/);
	});

	it('never checks dns, heartbeat or internal monitors', () => {
		expect(resolveSslSettings(m({ type: 'dns', target: 'example.com' })).sslCheck).toBe(0);
		expect(resolveSslSettings(m({ type: 'heartbeat', target: undefined })).sslCheck).toBe(0);
		expect(resolveSslSettings(m({ mode: 'internal' })).sslCheck).toBe(0);
	});

	it('validates ssl and ssl_sni values', () => {
		expect(() => resolveSslSettings(m({ ssl: 'yes' }))).toThrow(/true, false or "edge"/);
		expect(() => resolveSslSettings(m({ ssl_sni: 'bad name!' }))).toThrow(/ssl_sni/);
		expect(() => resolveSslSettings(m({ ssl: false, ssl_sni: 'example.com' }))).toThrow(/ssl_sni is set/);
	});
});

describe('validateSslRules', () => {
	it('requires warning > critical when both are explicit', () => {
		expect(validateSslRules('M', [{ severity: 'warning', threshold: 14 }, { severity: 'critical', threshold: 3 }])).toEqual({ hasWarning: true, hasCritical: true });
		expect(() => validateSslRules('M', [{ severity: 'warning', threshold: 3 }, { severity: 'critical', threshold: 3 }])).toThrow(/greater/);
		expect(validateSslRules('M', [{ severity: 'critical', threshold: 2 }])).toEqual({ hasWarning: false, hasCritical: true });
		expect(validateSslRules('M', [])).toEqual({ hasWarning: false, hasCritical: false });
	});
});
