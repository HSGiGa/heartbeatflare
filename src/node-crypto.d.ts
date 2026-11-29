// Minimal typing for the node:crypto surface cert-probe.ts uses (available under nodejs_compat).
// Declared locally instead of adding @types/node globally, whose timer types clash with Workers'.
declare module 'node:crypto' {
	export class X509Certificate {
		constructor(buffer: ArrayBufferView | ArrayBuffer | string);
		readonly validFrom: string;
		readonly validTo: string;
		readonly issuer: string;
		readonly subject: string;
		readonly serialNumber: string;
		readonly subjectAltName: string | undefined;
		checkHost(name: string): string | undefined;
		checkIP(ip: string): string | undefined;
	}
	interface Hash {
		update(data: ArrayBufferView | string): Hash;
		digest(encoding: 'hex'): string;
	}
	export function createHash(algorithm: string): Hash;
}
