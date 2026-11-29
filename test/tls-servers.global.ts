// Vitest globalSetup (runs in Node, not workerd): local TLS and plain-TCP servers for
// test/cert-probe.spec.ts. Ports are handed to the Worker-side tests via provide()/inject().
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import type { TestProject } from 'vitest/node';

const dir = join(import.meta.dirname, 'fixtures', 'tls');
const pem = (name: string) => readFileSync(join(dir, name), 'utf8');

// Counts completed handshakes and application bytes across servers: the probe must produce neither.
// fragmentSetupFailures proves setMaxSendFragment really applied on the fragmenting servers.
const stats = { secureConnections: 0, appBytes: 0, fragmentSetupFailures: 0 };

type Versions = { minVersion?: 'TLSv1.2' | 'TLSv1.3'; maxVersion?: 'TLSv1.2' | 'TLSv1.3' };

// SNI → certificate, with the server's protocol limits on every context (OpenSSL takes the version
// range from the context the SNI callback selects). chain.test also sends its CA.
function contexts(v: Versions): Record<string, SecureContext> {
	const ctx = (key: string, cert: string) => createSecureContext({ key: pem(key), cert, ...v });
	return {
		'rsa.test': ctx('rsa.key', pem('rsa.crt')),
		'ecdsa.test': ctx('ecdsa.key', pem('ecdsa.crt')),
		'expired.test': ctx('expired.key', pem('expired.crt')),
		'chain.test': ctx('chain.key', pem('chain.crt') + pem('ca.crt')),
	};
}

/** A TLS server built from raw sockets so options like setMaxSendFragment apply before the handshake. */
function tlsServer(v: Versions, fragment?: number): Server {
	const ctxs = contexts(v);
	return createNetServer((raw) => {
		raw.on('error', () => {});
		const tls = new TLSSocket(raw, {
			isServer: true,
			secureContext: ctxs['rsa.test'],
			SNICallback: (name, cb) => cb(null, ctxs[name] ?? ctxs['rsa.test']),
		});
		// Small records: the Certificate handshake message then spans many TLS records.
		if (fragment && !tls.setMaxSendFragment(fragment)) stats.fragmentSetupFailures++;
		tls.on('secure', () => stats.secureConnections++);
		tls.on('data', (d: Buffer) => (stats.appBytes += d.length));
		tls.on('error', () => {});
	});
}

async function listen(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return (server.address() as AddressInfo).port;
}

export default async function setup(project: TestProject) {
	const servers: Server[] = [];
	const add = (s: Server) => {
		servers.push(s);
		return listen(s);
	};

	const tls12 = await add(tlsServer({ maxVersion: 'TLSv1.2' }));
	const tls13 = await add(tlsServer({ minVersion: 'TLSv1.3' }));
	const both = await add(tlsServer({}));
	const fragmented12 = await add(tlsServer({ maxVersion: 'TLSv1.2' }, 512));
	const fragmented13 = await add(tlsServer({ minVersion: 'TLSv1.3' }, 512));

	// Plain TCP banner (e.g. SMTP without TLS): answers a ClientHello with non-TLS bytes.
	const plain = await add(
		createNetServer((s) => {
			s.on('error', () => {});
			s.end('220 not-tls.test ESMTP ready\r\n');
		}),
	);
	// Accepts and never answers: exercises the handshake timeout.
	const silent = await add(createNetServer((s) => s.on('error', () => {})));
	// A port that refuses connections: bind to learn a free port, then close it.
	const tmp = createNetServer();
	const refused = await listen(tmp);
	await new Promise<void>((resolve) => tmp.close(() => resolve()));

	// Control endpoint the Worker-side tests read stats from.
	const controlServer = createHttpServer((req, res) => {
		if (req.url === '/reset') {
			stats.secureConnections = 0;
			stats.appBytes = 0;
			stats.fragmentSetupFailures = 0;
		}
		res.setHeader('content-type', 'application/json');
		res.end(JSON.stringify(stats));
	});
	servers.push(controlServer as unknown as Server);
	const control = await listen(controlServer as unknown as Server);

	project.provide('tlsPorts', { tls12, tls13, both, fragmented12, fragmented13, plain, silent, refused, control });

	return async () => {
		await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
	};
}

declare module 'vitest' {
	export interface ProvidedContext {
		tlsPorts: {
			tls12: number;
			tls13: number;
			both: number;
			fragmented12: number;
			fragmented13: number;
			plain: number;
			silent: number;
			refused: number;
			control: number;
		};
	}
}
