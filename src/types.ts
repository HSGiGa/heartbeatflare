// Shared shapes: D1 row types (suffix DbRow mirrors column names), probe results, queue
// messages and view models. No runtime code.
export type MonitorDbRow = {
	id: string;
	name: string;
	type: string;
	mode: string;
	visibility: string;
	scrape_url: string | null;
	expected_status: string | null;
	body_match: string | null;
	interval_seconds: number;
	enabled: number;
	paused: number;
	created_at: string;
	updated_at: string;
	status: string | null;
	last_check_at: string | null;
	last_success_at: string | null;
	consecutive_failures: number | null;
	consecutive_successes: number | null;
	active_incident_id: string | null;
	// Certificate (native probe, certificate_state). ssl_not_after/ssl_issuer keep their legacy names
	// for API compatibility but come from the confirmed certificate; NULL when SSL checks are off.
	ssl_not_after: string | null;
	ssl_issuer: string | null;
	ssl_check?: number;
	ssl_edge_managed?: number;
	cert_status?: string | null;
	cert_probe_status?: string | null;
	cert_last_success_at?: string | null;
	cert_last_attempt_at?: string | null;
	cert_hostname_matches?: number | null;
	cert_endpoint?: string | null;
};

export type AlertRuleDbRow = {
	id: string;
	monitor_id: string;
	metric_name: string | null;
	condition: string;
	threshold: number;
	severity: string;
	failure_count: number;
	recovery_count: number;
	cooldown_seconds: number;
	escalation_seconds: number | null;
	enabled: number;
};

export type MonitorRow = {
	id: string;
	name: string;
	type: 'http' | 'tcp' | 'dns' | 'heartbeat';
	scrape_url: string | null;
	// HTTP-only probe assertions. expected_status: null = default 200-399;
	// body_match: null = no body substring assertion.
	expected_status: string | null;
	body_match: string | null;
	interval_seconds: number;
	ssl_check: number;
	// Workers VPC binding name for mode: internal monitors (Issue #18); null for external.
	vpc_binding: string | null;
	current_status: string | null;
	last_check_at: string | null;
	consecutive_failures: number;
	consecutive_successes: number;
	active_incident_id: string | null;
	ssl_not_after: string | null;
	ssl_issuer: string | null;
};

export type ProbeResult = {
	status: 'up' | 'down';
	latency_ms: number;
	tcp_connect_ms?: number;
	ssl_error?: boolean;
	error?: string;
};

// Certificate events (cert-monitor.ts). Kept apart from availability DOWN/UP so an expiring certificate
// never reads as an outage.
export type SslEventType = 'ssl_expiring' | 'ssl_critical' | 'ssl_expired' | 'ssl_renewed' | 'ssl_probe_stale' | 'ssl_probe_recovered';
export const SSL_EVENT_TYPES: readonly SslEventType[] = ['ssl_expiring', 'ssl_critical', 'ssl_expired', 'ssl_renewed', 'ssl_probe_stale', 'ssl_probe_recovered'];
export type NotificationEventType = 'down' | 'recovered' | 'escalation' | SslEventType;

export type SslEventDetails = {
	/** host:port the certificate was read from. */
	endpoint: string;
	/** Certificate expiry (ISO 8601). */
	notAfter?: string;
	issuer?: string;
	/** Remaining validity at the time of the event, in ms. */
	remainingMs?: number;
	/** Last successful observation (ISO 8601) — for stale events. */
	lastSuccessAt?: string | null;
	/** Probe failure kind / message — for stale events. */
	reason?: string;
	/** ssl_renewed: true when a different, later-expiring certificate was confirmed; false when the
	 *  current certificate was merely confirmed as fine (e.g. clearing a legacy false alert). */
	renewed?: boolean;
};

export type NotificationMessage = {
	incidentId: string;
	monitorId: string;
	monitorName: string;
	eventType: NotificationEventType;
	count: number;
	error?: string;
	details?: SslEventDetails;
};

export type NotificationChannelDbRow = {
	id: string;
	name: string;
	type: string;
	configuration: string;
};

// Active (open) incident keyed by metric class — derived from incidents JOIN alert_rules.
// class is alert_rules.metric_name, or '__connectivity__' when metric_name IS NULL.
export type ActiveIncidentRow = { monitor_id: string; class: string; incident_id: string; severity: string };
export type ActiveIncident = { id: string; severity: string };

// A maintenance window plus the ids of the monitors it affects (empty = global, all monitors).
export type MaintenanceWindowRow = {
	id: string;
	title: string;
	body: string | null;
	starts_at: string;
	ends_at: string;
	monitor_ids: string[];
};

export type UptimeDayRow = { monitor_id: string; day: string; avg_up: number };
export type LatencyRow = { monitor_id: string; latency_ms: number };
export type IncidentRow = {
	id: string;
	monitor_id: string;
	severity: string;
	status?: string;
	started_at: string;
	resolved_at: string | null;
	reason: string | null;
	monitor_name?: string;
	monitor_type?: string;
};

export type RuntimeEnv = Env & {
	CLOUDFLARE_ACCOUNT_ID?: string;
	D1_DATABASE_ID?: string;
	// Generated at deploy time from the configured notifications queue; scopes Queue analytics to this worker.
	QUEUE_ID?: string;
	CLOUDFLARE_RUNTIME_API_TOKEN?: string;
	WORKER_NAME?: string;
	// Generated at deploy time from package.json: the deployed version, shown in the status page footer.
	APP_VERSION?: string;
	// Generated at deploy time from config.yaml site.title: the status page heading + browser tab title.
	// Empty falls back to "HeartbeatFlare".
	SITE_TITLE?: string;
	// Generated at deploy time from config.yaml: JSON map of monitor id → custom HTTP probe headers,
	// with ${VAR} placeholders preserved (resolved against env at probe runtime). Non-secret.
	PROBE_HEADERS?: string;
	// Emitted by generate-wrangler.ts when deploy.vpc networks are configured. JSON-encoded array of
	// {binding, tunnel_id} so the runtime can query the CF API for backing-tunnel health.
	VPC_NETWORK_IDS?: string;
	// Emitted for configured VPC services. The runtime resolves each service's backing tunnel.
	VPC_SERVICE_IDS?: string;
};

// A Cloudflare Workers VPC binding (Issue #18): vpc_networks and vpc_services expose the same probe
// surface — fetch() for HTTP, connect() for raw TCP. Bindings are optional (only present when
// deploy.vpc is configured) and accessed dynamically by name, so this is kept structural.
export type VpcBinding = {
	fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	connect: (address: string) => Socket;
};

export type D1Usage = {
	readQueries: number;
	writeQueries: number;
	rowsRead: number;
	rowsWritten: number;
	databaseSizeBytes: number;
};

export type D1UsagePercent = {
	rowsRead: number;
	rowsWritten: number;
	storage: number;
};

export type WorkersUsage = {
	requests: number;
	errors: number;
	subrequests: number;
};

export type QueueUsage = {
	writeOperations: number;
	consumeOperations: number;
};

export type EmailRoutingUsage = {
	verified: string[];   // confirmed recipient addresses
	pending: string[];    // unverified — emails to these are silently dropped at runtime
};

export type VpcItemStatus = {
	binding: string;              // wrangler binding name, e.g. "DEMO_NETWORK"
	kind: 'network' | 'service';
	id: string;                   // tunnel_id, or service_id if association is unavailable
	status: string | null;        // 'healthy' | 'degraded' | 'down' | 'inactive' | 'active' | null
	name?: string;                // human name returned by the CF API
	connections?: number;
	lastConnectedAt?: string | null;
	createdAt?: string | null;
	tunnelResolved?: boolean;     // false only for a VPC service with no resolvable backing tunnel (id is then a service_id)
};

// Tunnel state is derived exclusively from configured Workers VPC bindings, never from an account-wide list.
export type TunnelStatus = {
	id: string;
	name: string;
	status: string | null;
	connections: number;
	lastConnectedAt: string | null;
	createdAt: string | null;
};

// A tunnel's runtime status shown once, joined with the Workers VPC binding(s) that use it (Issue #50).
export type TunnelGroup = {
	id: string;               // tunnel id when resolved; the service id otherwise (see tunnelResolved)
	tunnelResolved: boolean;  // false when a VPC service has no resolvable backing tunnel
	name: string;
	status: string | null;
	connections: number;
	lastConnectedAt: string | null;
	createdAt: string | null;
	bindings: Array<{ binding: string; kind: 'network' | 'service' }>;
};

export type PlanInfo = {
	label: string;
	rowsRead: number;
	rowsWritten: number;
	storageBytes: number;
};

// Hourly time series for the last ~24h, oldest→newest, gap-filled to a fixed length. Drives the
// sparklines on the usage page. Optional — degrades to null without breaking the rest of the block.
export type UsageTrends = {
	d1RowsRead: number[];
	d1RowsWritten: number[];
	workerRequests: number[];
	workerErrors: number[];
};

export type UsageSnapshot = {
	d1: D1Usage;
	d1Percent: D1UsagePercent;
	workers: WorkersUsage | null;
	queues: QueueUsage | null;
	email: EmailRoutingUsage | null;
	vpc: VpcItemStatus[] | null;
	tunnels: TunnelGroup[] | null;
	trends: UsageTrends | null;
	fetchedAt: string | null;
	plan: PlanInfo | null;
};

export type AuthConfigDbRow = {
	id: string;
	provider: string;
	team_name: string;
	aud: string;
	enabled: number;
};

export type ResolvedAuthConfig = {
	provider: 'cloudflare_access';
	team_name: string;
	aud: string;
};

export type Session = {
	email: string;
	name: string;
};

export type UsageGraphQLResponse = {
	data?: {
		viewer?: {
			accounts?: Array<{
				d1AnalyticsAdaptiveGroups?: Array<{
					sum?: Partial<Omit<D1Usage, 'databaseSizeBytes'> & { queryBatchResponseBytes: number }>;
				}>;
				d1StorageAdaptiveGroups?: Array<{
					max?: Partial<Pick<D1Usage, 'databaseSizeBytes'>>;
				}>;
				workersInvocationsAdaptive?: Array<{
					sum?: Partial<WorkersUsage>;
				}>;
			}>;
		};
	};
	errors?: unknown[];
};

// Queue operations are fetched separately and grouped by the actionType dimension (WriteMessage =
// produced, ReadMessage/DeleteMessage = consumed); the only sum field available is billableOperations.
export type QueueGraphQLResponse = {
	data?: {
		viewer?: {
			accounts?: Array<{
				queueMessageOperationsAdaptiveGroups?: Array<{
					sum?: { billableOperations?: number };
					dimensions?: { actionType?: string };
				}>;
			}>;
		};
	};
	errors?: unknown[];
};

// Hourly buckets for the sparklines, grouped by the datetimeHour dimension.
export type HourlyGroup<S> = { sum?: S; dimensions?: { datetimeHour?: string } };
export type TrendsGraphQLResponse = {
	data?: {
		viewer?: {
			accounts?: Array<{
				d1AnalyticsAdaptiveGroups?: Array<HourlyGroup<{ rowsRead?: number; rowsWritten?: number }>>;
				workersInvocationsAdaptive?: Array<HourlyGroup<{ requests?: number; errors?: number }>>;
			}>;
		};
	};
	errors?: unknown[];
};
