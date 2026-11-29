// Worker entry point. One Worker, three entry points:
//   fetch()     — status pages + JSON API (routes.ts)
//   scheduled() — cron tick: probing, alerting, rollups, cleanup (scheduler.ts); the separate
//                 */5 trigger runs the certificate-probe shadow check (cert-shadow.ts)
//   queue()     — notification delivery consumer (queue.ts)
import { CERT_SHADOW_CRON, handleCertShadow } from './cert-shadow';
import { configureLogging } from './log';
import { handleQueue } from './queue';
import { handleFetch } from './routes';
import { handleScheduled } from './scheduler';

export default {
	async fetch(request, env, ctx): Promise<Response> {
		configureLogging(env);
		return handleFetch(request, env, ctx);
	},

	async scheduled(event, env, ctx): Promise<void> {
		configureLogging(env);
		// Each cron expression is its own invocation with its own CPU budget; keep certificate work
		// off the per-minute availability tick.
		if (event.cron === CERT_SHADOW_CRON) {
			await handleCertShadow(env, event.scheduledTime);
			return;
		}
		await handleScheduled(env);
	},

	async queue(batch, env): Promise<void> {
		configureLogging(env);
		await handleQueue(batch, env);
	},
} satisfies ExportedHandler<Env>;
