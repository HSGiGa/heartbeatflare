import { parse } from 'yaml';
import Cloudflare from 'cloudflare';
import { assertUserConfig, loadConfig, loadConfigRaw, resolveDeploy, requireEnv, type DeployConfig } from './lib/deploy-config';
import { findDatabaseId } from './lib/d1';
import type { EmailChannelConfig } from './lib/email';
import { heartbeatSecretName, slug } from './lib/naming';
import { MAX_CHECKS_PER_RUN, probeDemandPerMinute } from '../src/limits';
import { collectVpcBindingNames, validateMonitorVpc, validateVpcConfig } from './lib/vpc';
import { validatePlacementConfig } from './lib/placement';
import { resolveSslSettings, validateSslRules, type SslSetting } from './lib/ssl-config';

const API_BASE = 'https://api.cloudflare.com/client/v4';

const token = requireEnv('CLOUDFLARE_API_TOKEN');
const accountId = requireEnv('CLOUDFLARE_ACCOUNT_ID');

// Resolved by name at the start of main(); the D1 exists by then (provision runs earlier).
let DB_ID = '';

interface AlertConfig {
	condition: string;
	severity: 'warning' | 'critical';
	failures: number;
	recovery: number;
	cooldown?: string;
	escalation?: string;
}

interface MonitorConfig {
	name: string;
	type: 'http' | 'tcp' | 'dns' | 'heartbeat';
	mode: 'external' | 'internal';
	visibility?: 'public' | 'private';
	// http(s): defaults on for https targets. tcp: defaults OFF; true = the port speaks TLS directly.
	// "edge" = certificate managed by a proxy/CDN edge (not probed). See scripts/lib/ssl-config.ts.
	ssl?: SslSetting;
	ssl_sni?: string;
	enabled?: boolean;
	target?: string; // required for all types except heartbeat (push)
	interval?: string;
	// HTTP-only. expected_status: healthy status spec — "200", "200-204", "2xx",
	// or a list [200, 301]; omit for the default 200-399. body_match: substring required in the
	// first ~8 KB of the response body; omit for no body assertion. Both stored in D1.
	expected_status?: string | number[];
	body_match?: string;
	// Required for mode: internal: the deploy.vpc binding name to probe through. Stored in D1.
	vpc_binding?: string;
	alerts?: AlertConfig[];
	notification_channels?: string[];
	// Custom HTTP probe headers (type: http only). Not stored in D1 — shipped to the Worker as the
	// generated PROBE_HEADERS var by scripts/generate-wrangler.ts. Listed here so the config type is honest.
	headers?: Record<string, string>;
}

interface NotificationTemplatesConfig {
	down?: string;
	recovered?: string;
	escalation?: string;
	ssl_expiring?: string;
	ssl_critical?: string;
	ssl_expired?: string;
	ssl_renewed?: string;
	ssl_probe_stale?: string;
	ssl_probe_recovered?: string;
}

interface SlackChannelConfig {
	name: string;
	type: 'slack';
	url: string;
	channel?: string;
	templates?: NotificationTemplatesConfig;
	is_default?: boolean;
}

interface WebhookChannelConfig {
	name: string;
	type: 'webhook';
	url: string;
	headers?: Record<string, string>;
	templates?: NotificationTemplatesConfig;
	is_default?: boolean;
}

interface TelegramChannelConfig {
	name: string;
	type: 'telegram';
	bot_token: string;
	chat_id: string;
	templates?: NotificationTemplatesConfig;
	is_default?: boolean;
}

type NotificationChannelConfig = SlackChannelConfig | WebhookChannelConfig | EmailChannelConfig | TelegramChannelConfig;

interface AuthConfig {
	provider: 'cloudflare_access';
	team_name: string;
	aud: string;
}

interface MaintenanceConfig {
	title: string;
	body?: string;
	starts_at: string;
	ends_at: string;
	monitors?: string[];
}

interface Config {
	monitors: MonitorConfig[];
	notification_channels?: NotificationChannelConfig[];
	auth?: AuthConfig;
	maintenance?: MaintenanceConfig[];
}

function parseInterval(interval: string): number {
	const m = interval.match(/^(\d+)([smhd])$/);
	if (!m) throw new Error(`Unknown interval format: ${interval}`);
	const n = parseInt(m[1], 10);
	const unit: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
	return n * unit[m[2]];
}

function parseCondition(condition: string): { dbCondition: string; threshold: number; metricName?: string } {
	if (/status\s*!=\s*200/.test(condition)) return { dbCondition: 'eq', threshold: 0 };
	if (/connect\s*!=\s*true/.test(condition) || /status\s*!=\s*up/.test(condition)) return { dbCondition: 'eq', threshold: 0 };
	const latMatch = condition.match(/latency\s*(>=|<=|>|<)\s*(\d+)/);
	if (latMatch) {
		const opMap: Record<string, string> = { '>': 'gt', '<': 'lt', '>=': 'gte', '<=': 'lte' };
		// metricName 'latency' routes this to the independent latency incident class in evaluateAlerts;
		// without it the rule would be stored as metric_name NULL and silently treated as connectivity.
		return { dbCondition: opMap[latMatch[1]], threshold: parseFloat(latMatch[2]), metricName: 'latency' };
	}
	const sslMatch = condition.match(/ssl_expiry(?:_days)?\s*<\s*(\d+)/i);
	if (sslMatch) return { dbCondition: 'lt', threshold: parseInt(sslMatch[1]), metricName: 'ssl_expiry' };
	throw new Error(`Cannot parse condition: ${condition}`);
}

// Normalizes a monitor's expected_status config into the canonical string stored in D1 (parsed at
// probe time by statusMatches). Accepts "200", "200-204", "2xx", or a number[] list; validates the
// shape here so a bad spec fails the import rather than silently never matching at runtime.
function normalizeExpectedStatus(name: string, value: string | number[] | undefined): string | null {
	if (value === undefined) return null;
	if (Array.isArray(value)) {
		if (value.length === 0) throw new Error(`Monitor "${name}": expected_status list must not be empty`);
		for (const c of value) {
			if (!Number.isInteger(c) || c < 100 || c > 599) throw new Error(`Monitor "${name}": invalid status code ${c} in expected_status`);
		}
		return JSON.stringify(value);
	}
	const spec = value.trim();
	// Codes are bounded to 100-599 for every form (single, range, list) to match the JSON schema and
	// list validation above — a 3-digit code outside that band could never match a real HTTP status.
	if (/^[1-5]xx$/i.test(spec)) return spec.toLowerCase();
	if (/^[1-5]\d{2}$/.test(spec)) return spec;
	const range = spec.match(/^([1-5]\d{2})-([1-5]\d{2})$/);
	if (range) {
		if (Number(range[1]) > Number(range[2])) throw new Error(`Monitor "${name}": expected_status range ${spec} is inverted`);
		return spec;
	}
	throw new Error(`Monitor "${name}": expected_status "${spec}" is not "NNN", "NNN-MMM", "Nxx" (codes 100-599), or a list`);
}

function parseDuration(value?: string): number {
	if (!value) return 0;
	const sMatch = value.match(/^(\d+)s$/);
	if (sMatch) return parseInt(sMatch[1]);
	const mMatch = value.match(/^(\d+)m$/);
	if (mMatch) return parseInt(mMatch[1]) * 60;
	const hMatch = value.match(/^(\d+)h$/);
	if (hMatch) return parseInt(hMatch[1]) * 3600;
	return 0;
}

function parseCooldown(cooldown?: string): number {
	return parseDuration(cooldown);
}

function parseEscalation(escalation?: string): number | null {
	if (!escalation) return null;
	const secs = parseDuration(escalation);
	return secs > 0 ? secs : null;
}

function normalizeTarget(monitor: MonitorConfig): string {
	if (!monitor.target) throw new Error(`Monitor "${monitor.name}" of type ${monitor.type} requires a target`);
	if (monitor.type !== 'tcp') return monitor.target;

	const normalized = monitor.target.startsWith('tcp://') ? monitor.target : `tcp://${monitor.target}`;
	const url = new URL(normalized);
	const port = Number(url.port);
	if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
		throw new Error(`Invalid TCP target for monitor "${monitor.name}": ${monitor.target}. Use host:port or tcp://host:port.`);
	}
	return `${url.hostname}:${port}`;
}

async function d1Query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
	const res = await fetch(`${API_BASE}/accounts/${accountId}/d1/database/${DB_ID}/query`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${token}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ sql, params }),
	});
	const data = (await res.json()) as {
		success: boolean;
		errors: { message: string }[];
		result: { results: T[] }[];
	};
	if (!data.success) throw new Error(`D1 error: ${data.errors.map((e) => e.message).join(', ')}`);
	return data.result[0]?.results ?? [];
}

async function main() {
	assertUserConfig();
	const raw = loadConfigRaw();
	const config = parse(raw) as Config;

	const deploy = loadConfig<{ deploy?: DeployConfig }>().deploy;
	const { databaseName } = resolveDeploy({ deploy });
	if (deploy?.vpc) validateVpcConfig(deploy.vpc);
	if (deploy?.placement) validatePlacementConfig(deploy.placement);
	const vpcBindings = collectVpcBindingNames(deploy?.vpc);

	const found = await findDatabaseId(new Cloudflare({ apiToken: token }), accountId, databaseName);
	if (!found) {
		console.error(`D1 database "${databaseName}" not found — run \`npm run provision\` first`);
		process.exit(1);
	}
	DB_ID = found;

	const yamlIds = config.monitors.map((m) => slug(m.name));
	const yamlChannelIds = new Set((config.notification_channels ?? []).map((c) => slug(c.name)));
	const knownChannelNames = new Set((config.notification_channels ?? []).map((c) => c.name));

	// Import channels before monitors so per-monitor assignments can reference valid channel IDs.
	for (const channel of config.notification_channels ?? []) {
		const id = slug(channel.name);
		console.log(`Importing channel: ${channel.name} (${id})`);
		const { name: _n, type: _t, is_default: _d, ...rest } = channel as unknown as Record<string, unknown>;
		const configuration = JSON.stringify(rest);
		await d1Query(
			`INSERT INTO notification_channels (id, name, type, configuration, secret_name, is_default, enabled)
       VALUES (?, ?, ?, ?, '', ?, 1)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         type = excluded.type,
         configuration = excluded.configuration,
         is_default = excluded.is_default,
         enabled = 1`,
			[id, channel.name, channel.type, configuration, channel.is_default ? 1 : 0],
		);
	}

	const existingChannels = await d1Query<{ id: string }>('SELECT id FROM notification_channels WHERE enabled = 1');
	const removedChannels = existingChannels.filter((r) => !yamlChannelIds.has(r.id));
	for (const r of removedChannels) {
		console.log(`Soft-deleting channel: ${r.id}`);
		await d1Query("UPDATE notification_channels SET enabled = 0 WHERE id = ?", [r.id]);
	}

	const existing = await d1Query<{ id: string }>('SELECT id FROM monitors WHERE enabled = 1');
	const existingIds = new Set(existing.map((r) => r.id));

	for (const monitor of config.monitors) {
		const id = slug(monitor.name);
		if (!id) throw new Error(`Monitor "${monitor.name}" produces an empty id — give it a name with letters or digits`);
		validateMonitorVpc(monitor, vpcBindings);
		const intervalSeconds = parseInterval(monitor.interval ?? '5m');
		const isHeartbeat = monitor.type === 'heartbeat';
		const isInternal = monitor.mode === 'internal';
		// Heartbeat is push-based: no probe target, no SSL probe. Its token lives in a Worker Secret;
		// D1 stores only the reference `secret:<NAME>`, with NAME derived from the monitor id.
		const scrapeUrl = isHeartbeat ? null : normalizeTarget(monitor);
		// Certificate checks (1.4.0): https on by default, tcp only with ssl: true, `ssl: edge` = not probed.
		// Internal and heartbeat monitors never (Worker sockets use public networking).
		const ssl = resolveSslSettings({ ...monitor, target: scrapeUrl ?? undefined });
		const sslCheck = ssl.sslCheck;
		if (ssl.notice) console.log(`  note: ${ssl.notice}`);
		const vpcBinding = isInternal ? monitor.vpc_binding! : null;
		const heartbeatToken = isHeartbeat ? `secret:${heartbeatSecretName(id)}` : null;
		// HTTP-only probe assertions; reject on other types so a silently-ignored setting can't hide.
		if (monitor.type !== 'http' && (monitor.expected_status !== undefined || monitor.body_match !== undefined)) {
			throw new Error(`Monitor "${monitor.name}": expected_status/body_match are only supported on type: http`);
		}
		const expectedStatus = monitor.type === 'http' ? normalizeExpectedStatus(monitor.name, monitor.expected_status) : null;
		const bodyMatch = monitor.type === 'http' ? (monitor.body_match ?? null) : null;

		console.log(`Importing monitor: ${monitor.name} (${id})${isHeartbeat ? ` [heartbeat secret: ${heartbeatSecretName(id)}]` : ''}`);

		// Upsert (not INSERT OR REPLACE): REPLACE deletes the row first, which would cascade
		// through ON DELETE CASCADE and wipe monitor_state, incidents, executions and metric_series
		// on every import. ON CONFLICT updates in place and preserves runtime data + created_at.
		await d1Query(
			`INSERT INTO monitors (id, name, type, mode, visibility, scrape_url, expected_status, body_match, interval_seconds, ssl_check, ssl_sni, ssl_edge_managed, vpc_binding, heartbeat_token, paused, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         type = excluded.type,
         mode = excluded.mode,
         visibility = excluded.visibility,
         scrape_url = excluded.scrape_url,
         expected_status = excluded.expected_status,
         body_match = excluded.body_match,
         interval_seconds = excluded.interval_seconds,
         ssl_check = excluded.ssl_check,
         ssl_sni = excluded.ssl_sni,
         ssl_edge_managed = excluded.ssl_edge_managed,
         vpc_binding = excluded.vpc_binding,
         heartbeat_token = excluded.heartbeat_token,
         paused = excluded.paused,
         enabled = 1,
         updated_at = datetime('now')`,
			[
				id,
				monitor.name,
				monitor.type,
				monitor.mode,
				monitor.visibility ?? 'private',
				scrapeUrl,
				expectedStatus,
				bodyMatch,
				intervalSeconds,
				sslCheck,
				ssl.sni,
				ssl.edgeManaged,
				vpcBinding,
				heartbeatToken,
				monitor.enabled === false ? 1 : 0,
			],
		);

		const alerts = monitor.alerts ?? [];
		const explicitSsl = validateSslRules(
			monitor.name,
			alerts.map((a) => ({ a, p: parseCondition(a.condition) })).filter(({ p }) => p.metricName === 'ssl_expiry').map(({ a, p }) => ({ severity: a.severity, threshold: p.threshold })),
		);
		for (let i = 0; i < alerts.length; i++) {
			const alert = alerts[i];
			const alertId = `${id}-alert-${i}`;
			const { dbCondition, threshold, metricName } = parseCondition(alert.condition);
			const cooldownSeconds = parseCooldown(alert.cooldown);
			const escalationSeconds = parseEscalation(alert.escalation);

			// Rule ids are positional: if this id used to hold a rule of another metric class (e.g. an
			// ssl_expiry rule replaced by a latency one), close its open incidents first — otherwise they
			// would silently change class and never be reconciled.
			await d1Query(
				`UPDATE incidents SET status = 'resolved', resolved_at = ?, reason = COALESCE(reason, '') || ' — alert rule redefined'
         WHERE alert_rule_id = ? AND status = 'open'
           AND EXISTS (SELECT 1 FROM alert_rules WHERE id = ? AND COALESCE(metric_name, '') <> ?)`,
				[new Date().toISOString(), alertId, alertId, metricName ?? ''],
			);
			// Upsert: incidents.alert_rule_id references this row (no cascade), so a REPLACE
			// delete would fail or orphan history. ON CONFLICT updates the rule in place.
			await d1Query(
				`INSERT INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, escalation_seconds, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT(id) DO UPDATE SET
           monitor_id = excluded.monitor_id,
           metric_name = excluded.metric_name,
           condition = excluded.condition,
           threshold = excluded.threshold,
           severity = excluded.severity,
           failure_count = excluded.failure_count,
           recovery_count = excluded.recovery_count,
           cooldown_seconds = excluded.cooldown_seconds,
           escalation_seconds = excluded.escalation_seconds,
           enabled = 1`,
				[alertId, id, metricName ?? null, dbCondition, threshold, alert.severity, alert.failures, alert.recovery, cooldownSeconds, escalationSeconds],
			);
		}
		// Disable explicit rules removed from the YAML (positional ids beyond the current list), so a
		// deleted rule — e.g. a custom ssl_expiry threshold — stops applying. Rows are kept: incidents
		// reference them.
		await d1Query(
			`UPDATE alert_rules SET enabled = 0 WHERE monitor_id = ? AND id LIKE ? AND CAST(substr(id, ?) AS INTEGER) >= ?`,
			[id, `${id}-alert-%`, `${id}-alert-`.length + 1, alerts.length],
		);

		// Per-monitor channel routing. An explicit list pins the monitor to those channels;
		// omitting the key (or giving an empty list) clears any per-monitor assignment so the
		// monitor falls back to the is_default channels. We always fully reconcile D1 with the
		// YAML — including the omitted case — so stale assignments never linger after a list is
		// removed (otherwise fetchNotificationChannels keeps using the old per-monitor rows and
		// the default fallback never kicks in).
		const channelNames = monitor.notification_channels ?? [];
		for (const channelName of channelNames) {
			if (!knownChannelNames.has(channelName)) {
				console.warn(`Warning: monitor "${monitor.name}" references unknown channel "${channelName}" — channel not found in notification_channels config`);
			}
			const channelId = slug(channelName);
			await d1Query(
				`INSERT INTO monitor_notification_channels (monitor_id, channel_id, notify_on, enabled)
         VALUES (?, ?, '["incident_open","incident_resolved"]', 1)
         ON CONFLICT(monitor_id, channel_id) DO UPDATE SET enabled = 1`,
				[id, channelId],
			);
		}
		// Disable every assignment not in the YAML list. Empty list → disable all → use defaults.
		if (channelNames.length > 0) {
			const placeholders = channelNames.map(() => '?').join(', ');
			const channelIds = channelNames.map((n) => slug(n));
			await d1Query(
				`UPDATE monitor_notification_channels SET enabled = 0 WHERE monitor_id = ? AND channel_id NOT IN (${placeholders})`,
				[id, ...channelIds],
			);
		} else {
			await d1Query(`UPDATE monitor_notification_channels SET enabled = 0 WHERE monitor_id = ?`, [id]);
		}

		// Certificate rules, reconciled on every import (re-enabled when SSL is turned back on):
		//   <id>-ssl-warn / <id>-ssl-crit — default expiry thresholds per severity, enabled unless an
		//     explicit ssl_expiry rule of that severity exists. Their stored 7d / 1d are the caps; the
		//     runtime scales them down for short-lived certificates (src/cert-policy.ts).
		//   <id>-ssl-probe — "certificate check stale" incidents.
		const sslRuleUpsert = `INSERT INTO alert_rules (id, monitor_id, metric_name, condition, threshold, severity, failure_count, recovery_count, cooldown_seconds, enabled)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0, ?)
         ON CONFLICT(id) DO UPDATE SET metric_name = excluded.metric_name, condition = excluded.condition,
           threshold = excluded.threshold, severity = excluded.severity, enabled = excluded.enabled`;
		const sslOn = sslCheck === 1;
		await d1Query(sslRuleUpsert, [`${id}-ssl-warn`, id, 'ssl_expiry', 'lt', 7, 'warning', sslOn && !explicitSsl.hasWarning ? 1 : 0]);
		await d1Query(sslRuleUpsert, [`${id}-ssl-crit`, id, 'ssl_expiry', 'lt', 1, 'critical', sslOn && !explicitSsl.hasCritical ? 1 : 0]);
		await d1Query(sslRuleUpsert, [`${id}-ssl-probe`, id, 'ssl_probe', 'gt', 0, 'warning', sslOn ? 1 : 0]);
		if (!sslOn) {
			// Certificate checks are off for this monitor: close its certificate incidents (no notification).
			const closed = await d1Query<{ id: string }>(
				`UPDATE incidents SET status = 'resolved', resolved_at = ?, reason = COALESCE(reason, '') || ' — certificate checks disabled'
         WHERE monitor_id = ? AND status = 'open'
           AND alert_rule_id IN (SELECT id FROM alert_rules WHERE monitor_id = ? AND metric_name IN ('ssl_expiry', 'ssl_probe'))
         RETURNING id`,
				[new Date().toISOString(), id, id],
			);
			if (closed.length > 0) console.log(`  closed ${closed.length} certificate incident(s): certificate checks disabled`);
		}
	}

	// Certificate check capacity: the */5 certificate cron probes up to 4 monitors per run (1,152/day).
	// Worst case a monitor in CRITICAL is re-checked every 15 min (96/day).
	const sslMonitors = config.monitors.filter((m) => {
		try {
			return resolveSslSettings({ ...m, target: m.target }).sslCheck === 1;
		} catch {
			return false;
		}
	}).length;
	console.log(`Certificate checks: ${sslMonitors} monitor(s); steady state ~${sslMonitors * 2}/day, worst case ${sslMonitors * 96}/day of 1152/day capacity.`);
	if (sslMonitors * 96 > 1152) {
		console.warn('Warning: if many certificates are critical at once, certificate re-checks will lag behind their 15-minute target.');
	}

	// Capacity check: the cron scheduler probes at most MAX_CHECKS_PER_RUN monitors/min directly. If the
	// configured intervals demand more, they can't all be honoured — warn (don't fail). Uses the same pure
	// math as the runtime so the estimate matches behaviour.
	const probeDemand = probeDemandPerMinute(
		config.monitors.map((m) => ({ type: m.type, interval_seconds: parseInterval(m.interval ?? '5m'), mode: m.mode })),
	);
	if (probeDemand > MAX_CHECKS_PER_RUN) {
		console.warn(
			`Warning: monitors require ~${probeDemand.toFixed(1)} probes/min but the scheduler runs at most ` +
				`${MAX_CHECKS_PER_RUN}/min on the Free plan. Checks will lag their configured intervals ` +
				`(≈${(probeDemand / MAX_CHECKS_PER_RUN).toFixed(1)}× slower, an estimate). Increase intervals, ` +
				`reduce monitors, or move to Workers Paid.`,
		);
	}

	const removed = [...existingIds].filter((id) => !yamlIds.includes(id));
	for (const id of removed) {
		console.log(`Soft-deleting monitor: ${id}`);
		await d1Query("UPDATE monitors SET enabled = 0, updated_at = datetime('now') WHERE id = ?", [id]);
		await d1Query('UPDATE monitor_notification_channels SET enabled = 0 WHERE monitor_id = ?', [id]);
	}

	if (config.auth) {
		console.log('Importing auth config...');
		await d1Query(
			`INSERT OR REPLACE INTO auth_config (id, provider, team_name, aud, enabled, updated_at)
       VALUES ('default', ?, ?, ?, 1, datetime('now'))`,
			[config.auth.provider, config.auth.team_name, config.auth.aud],
		);
		console.log('Auth config imported.');
	} else {
		await d1Query(`UPDATE auth_config SET enabled = 0, updated_at = datetime('now') WHERE id = 'default'`);
	}

	// Maintenance windows: upsert each window (id = slug(title)) and re-sync its affected
	// monitors, then hard-delete windows no longer in YAML (CASCADE clears their monitor links).
	const windows = config.maintenance ?? [];
	const windowIds = windows.map((w) => slug(w.title));
	for (const w of windows) {
		const id = slug(w.title);
		console.log(`Importing maintenance window: ${w.title} (${id})`);
		await d1Query(
			`INSERT INTO maintenance_windows (id, title, body, starts_at, ends_at, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         body = excluded.body,
         starts_at = excluded.starts_at,
         ends_at = excluded.ends_at,
         enabled = 1,
         updated_at = datetime('now')`,
			[id, w.title, w.body ?? null, w.starts_at, w.ends_at],
		);
		// Re-sync affected monitors: clear then insert the configured set (empty = global window).
		await d1Query('DELETE FROM maintenance_window_monitors WHERE window_id = ?', [id]);
		for (const monitorName of w.monitors ?? []) {
			await d1Query('INSERT OR IGNORE INTO maintenance_window_monitors (window_id, monitor_id) VALUES (?, ?)', [id, slug(monitorName)]);
		}
	}
	const existingWindows = await d1Query<{ id: string }>('SELECT id FROM maintenance_windows');
	for (const r of existingWindows.filter((row) => !windowIds.includes(row.id))) {
		console.log(`Deleting maintenance window: ${r.id}`);
		await d1Query('DELETE FROM maintenance_windows WHERE id = ?', [r.id]);
	}

	// Ensure channel assignments are disabled for any monitor that is disabled,
	// regardless of when it was soft-deleted (catches pre-existing stale rows too).
	await d1Query(
		'UPDATE monitor_notification_channels SET enabled = 0 WHERE monitor_id IN (SELECT id FROM monitors WHERE enabled = 0)',
	);

	// A soft-deleted monitor is never probed again, so its open incident can never auto-resolve.
	// Resolve it and clear the active-incident pointer — covers this import's removals and any
	// pre-existing stale rows from earlier soft-deletes.
	await d1Query(
		"UPDATE incidents SET status = 'resolved', resolved_at = datetime('now') WHERE status = 'open' AND monitor_id IN (SELECT id FROM monitors WHERE enabled = 0)",
	);
	await d1Query(
		'UPDATE monitor_state SET active_incident_id = NULL WHERE monitor_id IN (SELECT id FROM monitors WHERE enabled = 0)',
	);

	console.log(
		`Import complete. ${config.monitors.length} monitor(s) imported, ${removed.length} soft-deleted, ${config.notification_channels?.length ?? 0} channel(s) imported, ${removedChannels.length} channel(s) soft-deleted, ${windows.length} maintenance window(s) imported.`,
	);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
