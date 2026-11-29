-- Feature: native TLS certificate monitoring (1.4.0, issue #78). Additive-only.
--
-- certificate_state holds one row per SSL-checked monitor, written only by the */5 certificate cron:
--   * the CONFIRMED certificate (what status, badge and alerts are based on),
--   * a PENDING newer certificate awaiting confirmation (hysteresis against backends that serve
--     different certificates),
--   * probe health and scheduling (next_check_at, backoff, claim for overlapping cron invocations).
-- The legacy monitor_state.ssl_not_after / ssl_issuer columns stay but are no longer written.
-- lint-ok: CREATE TABLE / CREATE INDEX / ALTER TABLE ADD COLUMN are non-destructive.
CREATE TABLE IF NOT EXISTS certificate_state (
	monitor_id TEXT PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
	-- Endpoint the confirmed/pending certificate belongs to; a change resets the row.
	hostname TEXT NOT NULL,
	port INTEGER NOT NULL,
	sni TEXT NOT NULL,
	-- Confirmed certificate
	not_before TEXT,
	not_after TEXT,
	issuer TEXT,
	subject TEXT,
	fingerprint_sha256 TEXT,
	tls_version TEXT,
	hostname_matches INTEGER,
	-- Pending (newer) certificate seen but not yet confirmed
	pending_fingerprint TEXT,
	pending_not_after TEXT,
	pending_count INTEGER NOT NULL DEFAULT 0,
	-- UNKNOWN | VALID | WARNING | CRITICAL | EXPIRED | NOT_YET_VALID
	certificate_status TEXT NOT NULL DEFAULT 'UNKNOWN',
	-- UNKNOWN (never attempted) | OK | ERROR | STALE
	probe_status TEXT NOT NULL DEFAULT 'UNKNOWN',
	probe_error_kind TEXT,
	last_error TEXT,
	consecutive_errors INTEGER NOT NULL DEFAULT 0,
	last_success_at TEXT,
	last_attempt_at TEXT,
	next_check_at TEXT,
	monitoring_since TEXT NOT NULL,
	-- Claim taken by a cron invocation for the probe it is running (overlap protection).
	claim_id TEXT,
	claimed_until TEXT
);
CREATE INDEX IF NOT EXISTS idx_certificate_state_next_check ON certificate_state(next_check_at);

-- Optional TLS server name when it differs from the target host.
ALTER TABLE monitors ADD COLUMN ssl_sni TEXT;
-- `ssl: edge` — certificate managed by a proxy/CDN edge (e.g. Cloudflare-proxied hosts, which Worker
-- sockets cannot reach). No probe, no certificate alerts; the status page shows "edge-managed".
ALTER TABLE monitors ADD COLUMN ssl_edge_managed INTEGER NOT NULL DEFAULT 0 CHECK (ssl_edge_managed IN (0, 1));
