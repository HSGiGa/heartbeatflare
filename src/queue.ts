// Notification queue consumer. One message per incident open/resolve/escalation (produced by alerts.ts
// and the scheduler); delivers to the monitor's channels and records each attempt in notification_deliveries.
import { log } from './log';
import { fetchNotificationChannels, sendToChannel } from './notify';
import { SSL_EVENT_TYPES, type NotificationEventType, type NotificationMessage, type SslEventDetails } from './types';

// Exponential backoff for failed notification deliveries, tuned for transient downstream outages
// (Mattermost/Telegram 5xx/429/timeouts): fast first retries catch brief blips, capped growth avoids
// hammering a struggling provider. `attempts` is 1-based (Cloudflare's msg.attempts).
export function retryBackoffBase(attempts: number): number {
	return Math.min(10 * 2 ** (attempts - 1), 180); // 10, 20, 40, 80, 160, 180…
}

// Equal jitter over the base — keeps simultaneous incidents from retrying in lock-step against the
// same provider. Returns an integer in [base/2, base].
export function retryDelaySeconds(attempts: number): number {
	const base = retryBackoffBase(attempts);
	return Math.round(base / 2 + Math.random() * (base / 2));
}

export function asNotificationMessage(value: unknown): NotificationMessage | null {
	if (!value || typeof value !== 'object') return null;
	const msg = value as Partial<NotificationMessage>;
	if (
		typeof msg.incidentId !== 'string' ||
		typeof msg.monitorId !== 'string' ||
		typeof msg.monitorName !== 'string' ||
		!isEventType(msg.eventType) ||
		typeof msg.count !== 'number'
	) {
		return null;
	}
	return {
		incidentId: msg.incidentId,
		monitorId: msg.monitorId,
		monitorName: msg.monitorName,
		eventType: msg.eventType,
		count: msg.count,
		error: typeof msg.error === 'string' ? msg.error : undefined,
		details: asDetails(msg.details),
	};
}

function isEventType(value: unknown): value is NotificationEventType {
	return value === 'down' || value === 'recovered' || value === 'escalation' || (SSL_EVENT_TYPES as readonly unknown[]).includes(value);
}

// Keeps only the known, correctly-typed detail fields; anything else in a queued body is dropped.
function asDetails(value: unknown): SslEventDetails | undefined {
	if (!value || typeof value !== 'object') return undefined;
	const d = value as Record<string, unknown>;
	if (typeof d.endpoint !== 'string') return undefined;
	const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
	return {
		endpoint: d.endpoint,
		notAfter: str(d.notAfter),
		issuer: str(d.issuer),
		remainingMs: typeof d.remainingMs === 'number' && Number.isFinite(d.remainingMs) ? d.remainingMs : undefined,
		lastSuccessAt: d.lastSuccessAt === null ? null : str(d.lastSuccessAt),
		reason: str(d.reason),
		renewed: typeof d.renewed === 'boolean' ? d.renewed : undefined,
	};
}

export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
	const now = new Date().toISOString();
	await Promise.allSettled(
		batch.messages.map(async (msg) => {
			const body = asNotificationMessage(msg.body);
			if (!body) {
				msg.ack();
				return;
			}

			const { incidentId, monitorId } = body;
			const channels = await fetchNotificationChannels(env, monitorId);
			if (channels.length === 0) {
				msg.ack(); // nothing to deliver to — retrying would never succeed
				return;
			}
			const outcomes = await Promise.allSettled(channels.map((ch) => sendToChannel(env, ch, body, now, msg.attempts)));
			const anyDelivered = outcomes.some((o) => o.status === 'fulfilled' && o.value === true);
			// Retry only on total failure: re-delivering would double-notify already-successful channels.
			// The queue's max_retries bound (wrangler.jsonc) caps attempts before the message is dropped.
			if (anyDelivered) msg.ack();
			else {
				const delaySeconds = retryDelaySeconds(msg.attempts);
				log('warn', 'notification.retry', { incidentId, attempt: msg.attempts, delaySeconds });
				msg.retry({ delaySeconds });
			}
		}),
	);
}
