# Configuration

`config.yaml` describes the service you want heartbeatflare to run: the Worker name, optional
Cloudflare Access settings, notification channels, monitors, alert rules and maintenance windows. It
is validated by [`config.schema.json`](../config.schema.json).

Start from the tracked example and commit your own copy:

```sh
cp config.example.yaml config.yaml
```

Local dev and tests can fall back to `config.example.yaml`, but production deploys require your own
`config.yaml`. That deliberate failure mode prevents the demo config from being shipped by accident.

The Worker does **not** read YAML at runtime. During deploy, `config:import` reads `config.yaml`,
reconciles the relevant D1 tables, and the deployed Worker reads D1 plus Worker secrets. Treat every
config edit as a normal git change: edit YAML, commit it, deploy it.

- [Mental model](#mental-model)
- [File overview](#file-overview)
- [Editing workflow](#editing-workflow)
- [`deploy`](#deploy)
- [`monitors`](#monitors)
- [`alerts`](#alerts)
- [`notification_channels`](#notification_channels)
- [`auth` (optional)](#auth-optional)
- [`maintenance`](#maintenance)
- [Internal monitors via Workers VPC](#deployvpc-internal-monitors)
- [Public endpoints](#public-endpoints)
- [Secrets and `${VAR}` placeholders](#secrets-and-var-placeholders)
- [Import semantics](#import-semantics)
- [Full example](#full-example)

## Mental model

The YAML file answers five questions:

- **What Worker and Cloudflare data resources should this deployment use?**
  `deploy` generates `wrangler.jsonc` and creates or finds D1 and Queue by name.
- **Should `/private` trust Cloudflare Access JWTs?**
  `auth` stores Access verifier settings in D1. The actual Access app is configured in Cloudflare.
- **Where should incident messages go?**
  `notification_channels` stores channel definitions in D1. Secret values stay in Worker Secrets.
- **What should be checked?**
  `monitors` stores probes, intervals, alert rules and notification routing in D1.
- **Is planned work happening?**
  `maintenance` stores windows in D1. Active windows suppress checks and show a banner.

`config.yaml` owns desired state. Runtime history, incidents, executions, metrics and notification
delivery attempts are owned by the Worker and are not overwritten by config import.

## File overview

```yaml
deploy:                  # required — worker name, optional custom domain, resource name overrides
site:                    # optional — status page branding (page title / header)
auth:                    # optional — Cloudflare Access verification for the /private page
notification_channels:   # optional — where incident notifications are delivered
monitors:                # required — what to probe and the alert rules for each monitor
maintenance:             # optional — planned-work windows that suppress probing + show a banner
```

Only `deploy` and `monitors` are required. Everything else is optional. In particular, omit `auth`
if you only need the public status page: `/public`, `/feed.xml` and public badges still work.

## Editing workflow

1. Edit `config.yaml`.
2. Keep secrets as `${VAR}` placeholders instead of literal tokens or webhook URLs.
3. Run a local check when possible: `npm run wrangler:generate:local` catches deploy-time config
   issues such as VPC binding references and invalid probe headers.
4. Commit the config change.
5. Deploy locally with `npm run deploy:prod`, or push and let CI run the same pipeline.

The import is idempotent. Adding or changing items updates D1 in place. Removing a monitor or
channel soft-disables it so runtime history is preserved; removing a maintenance window deletes that
window. Details are in [Import semantics](#import-semantics).

## `deploy`

The single place to configure deployment. Resource names derive from `name` unless overridden;
no D1 or queue IDs are ever stored in the repo (they are resolved by name at deploy time into the
generated `wrangler.jsonc`).

```yaml
deploy:
  name: status                  # worker name; D1/queue names derive from it
  domain: status.example.com    # custom domain route; omit to serve on workers.dev only
  # database_name: ...          # default: ${name}-prod-db
  # queue_name: ...             # default: ${name}-notifications
```

Fields:

- `name` (required): Worker name, lowercase letters/numbers/dashes. Used for the Worker script and
  as the default prefix for D1 and Queue names.
- `domain`: custom domain route, for example `status.example.com`. Omit it to serve only on
  `<name>.<subdomain>.workers.dev`. The DNS zone must already exist in the Cloudflare account.
- `database_name`: override the derived D1 database name.
- `queue_name`: override the derived queue name.
- `vpc`: Cloudflare Workers VPC bindings for `mode: internal` monitors. See
  [`deploy.vpc`](#deployvpc-internal-monitors).
- `placement`: Cloudflare Workers placement hints (Smart Placement / region / hostname). See
  [`deploy.placement`](#deployplacement-workers-placement).

## `site` (optional)

Status page branding. Omit the whole section to use the default `HeartbeatFlare` name.

```yaml
site:
  title: Acme Status   # heading in the page header + browser tab
```

Fields:

- `title`: text shown as the header heading (next to the logo) and in the browser tab
  (`<title>`). Defaults to `HeartbeatFlare` when unset. Applied at deploy time — it is baked into
  the generated `wrangler.jsonc` as the `SITE_TITLE` var, so changing it requires a redeploy
  (`npm run wrangler:generate` runs as part of `deploy`).

## `monitors`

Each monitor declares what to probe and its alert rules. Required fields: `name`, `type`, `mode`
(and `target` for everything except heartbeat). `visibility` (`public` | `private`) controls
which status page shows it; `interval` accepts `s` / `m` / `h` / `d` suffixes (60s minimum).

```yaml
monitors:
  - name: Example API
    type: http
    mode: external
    visibility: public
    target: https://api.example.com/health
    interval: 60s
    alerts:
      - condition: "status != 200"
        severity: critical
        failures: 2
        recovery: 2
        cooldown: 300s
```

Two monitor fields are easy to mix up, but they are independent:

- `visibility` controls **who can see the result** on status pages, feeds and badges.
- `mode` controls **which network path the probe uses**.

That means all four combinations are valid when the monitor type supports the selected mode:

- `mode: external`, `visibility: public`: public internet target shown on the public status page.
- `mode: external`, `visibility: private`: public internet target monitored for operators only.
- `mode: internal`, `visibility: private`: private-network target shown only on `/private`.
- `mode: internal`, `visibility: public`: private-network target whose status is safe to publish.
  The target itself remains unreachable from the public internet.

Monitor-level fields:

- `name` (required): human-readable name. The stable monitor id is derived from it by lowercasing
  and hyphenating, so rename carefully if you want to preserve history under the same id.
- `type` (required): `http`, `tcp`, `dns` or `heartbeat`.
- `mode` (required): `external` probes over the public internet. `internal` probes through a
  `deploy.vpc` binding and currently supports only `http` and `tcp`.
- `visibility`: `public` shows on `/public`, feed and badges. `private` shows only on `/private`.
  Default `private`.
- `target` (required except heartbeat): URL for HTTP, `host:port` for TCP, hostname for DNS. Omit
  for `type: heartbeat`.
- `interval`: check interval or expected heartbeat period. Minimum `60s`; examples: `60s`, `5m`,
  `6h`, `1d`. Default `5m`.

  > **Scheduler capacity (Free plan).** The cron tick probes a bounded number of monitors per minute
  > (default 3) so per-invocation CPU stays within the Free 10 ms limit. If your monitors collectively
  > demand more than that — `Σ (60 / interval_seconds)` over enabled pull monitors of type http/tcp/dns,
  > **including `mode: internal`** — checks run slower than configured: the effective cadence stretches by
  > roughly `demand ÷ capacity` (an estimate; actual order is oldest-checked-first and varies with
  > timeouts/errors). `npm run config:import` prints a warning when you exceed it, and the status page
  > shows an amber "N monitors behind their interval" banner. Raise intervals, reduce monitors, or move
  > to Workers Paid for more headroom. Heartbeat monitors are push-driven and don't count.
- `alerts`: alert rules for this monitor. If omitted, no connectivity incident is opened. HTTP/TCP
  SSL expiry defaults may still be added when SSL checks are enabled.
- `enabled`: set `false` to pause the monitor while keeping it visible and preserving history.
  Default `true`.
- `ssl`: for external HTTP/TCP monitors, enables SSL expiry checks. Default `true`; set `false` for
  plaintext TCP or when certificate checks do not apply.
- `headers` (HTTP only): extra HTTP probe headers. Values can use `${VAR}` Worker secrets.
  `User-Agent` cannot be set here.
- `expected_status` (HTTP only): HTTP status codes considered healthy. Omit for the default
  `200-399` (2xx **and** 3xx healthy). Forms: an exact code `"200"`, an inclusive range `"200-204"`,
  a class `"2xx"`, or a list of exact codes `[200, 301]`.
- `body_match` (HTTP only): a substring that must appear in the first ~8 KB of the response body;
  if it is absent the check is marked down. Omit for no body assertion. Only the status check runs
  when this is unset — the body is not downloaded. Note: probes do **not** follow redirects (see
  below). On a redirecting endpoint the substring is matched against the redirect response's own
  body — typically the short "moved" representation a 3xx carries (RFC 9110 §15.4), not the target
  page — so it will usually fail. Point `body_match` monitors at the final URL, or drop the assertion.
- `notification_channels`: list of channel names for this monitor. If omitted or empty, the monitor
  uses channels with `is_default: true`.
- `vpc_binding` (internal only): name of a `deploy.vpc.networks[].binding` or
  `deploy.vpc.services[].binding`. Required for `mode: internal`; invalid for `mode: external`.

Per-monitor notification routing example:

```yaml
notification_channels:
  - name: Ops Webhook
    type: webhook
    url: ${OPS_WEBHOOK_URL}
    is_default: true
  - name: Database Team
    type: telegram
    bot_token: ${TELEGRAM_BOT_TOKEN}
    chat_id: ${DATABASE_TEAM_CHAT_ID}

monitors:
  - name: Primary Postgres
    type: tcp
    mode: external
    visibility: private
    target: db.example.com:5432
    interval: 60s
    notification_channels: [Database Team]
    alerts:
      - condition: "connect != true"
        severity: critical
        failures: 2
        recovery: 2
```

### HTTP / HTTPS monitors

`type: http`. Probes `target` (a URL) and checks the response. By default a `2xx` or `3xx` status is
healthy; narrow or widen this with `expected_status`, and optionally require a response-body
substring with `body_match` (see the monitor fields above). Supports `latency` and `ssl_expiry`
conditions.

Redirects are **not** followed: the probe evaluates the first response directly (a 3xx is healthy by
default). This mirrors AWS Route 53 health-check semantics — point the monitor at the final URL if
you want to assert its status or body. To treat redirects as unhealthy, set `expected_status` to a
2xx-only spec (e.g. `"2xx"` or `"200-204"`).

#### Custom request headers

`http` monitors can send custom request headers — useful for endpoints that expect an auth token, an
environment hint, or other routing header. Every HTTP probe also sends a fixed
`User-Agent: heartbeatflare/1.0` to make probes easy to spot in access logs. Header values support
`${VAR}` substitution from Worker secrets, resolved at probe time — the literal `${VAR}` is never
sent to the target, and if the referenced secret is unset the check fails (status `down`, opening an
incident) instead of probing.

```yaml
  - name: Example API
    type: http
    mode: external
    visibility: private
    target: https://api.example.com/health
    interval: 60s
    headers:
      X-Healthcheck-Token: ${HEALTHCHECK_TOKEN}
      X-Environment: production
    alerts:
      - condition: "status != 200"
        severity: critical
        failures: 2
        recovery: 2
```

`headers` are valid only on `type: http` — the config schema and `wrangler:generate` reject them on
tcp/dns/heartbeat monitors. They are **not** stored in D1; they ship to the Worker as the generated
`PROBE_HEADERS` var (with `${VAR}` placeholders preserved) and therefore update on **deploy**, not on
a standalone `config:import`. `secrets:sync` picks up the referenced secrets automatically. Keep the
total small — Worker plain-text vars are limited to a few KB on the Free plan.

The fixed User-Agent cannot be set or overridden by config — a `User-Agent` header fails generation.

> ⚠️ The default User-Agent is for request **identification only**, not authentication — it is
> non-secret and trivially spoofed. Use a `${VAR}` secret header for any access that must be gated.

### TCP monitors

`type: tcp`. `target` is `host:port`. Condition: `connect != true` (connection could not be
established). Supports `latency` and, with `ssl: true`, `ssl_expiry`.

### DNS monitors

`type: dns`. `target` is a hostname. Condition: `status != up` (query returned no records or
timed out).

### Internal monitors (`mode: internal`)

> **Beta**, builds on [Cloudflare Workers VPC](https://developers.cloudflare.com/workers-vpc/).

By default monitors are `mode: external` and probe over the public internet. `mode: internal`
monitors probe **private** targets through a Workers VPC binding declared under
[`deploy.vpc`](#deployvpc-internal-monitors). Set `vpc_binding` to the name of a network or service
binding; HTTP probes use the binding's `fetch()`, TCP probes its `connect()`.

`mode: internal` does not automatically mean `visibility: private`. Use `visibility` deliberately:
set it to `private` for operator-only checks, or `public` when it is acceptable to publish only the
status of a private dependency.

```yaml
  - name: Internal API
    type: http
    mode: internal
    vpc_binding: DEMO_SERVICE      # a deploy.vpc network/service binding name
    visibility: private
    target: http://demo.internal/health
    interval: 60s
    ssl: false
    alerts:
      - condition: "status != 200"
        severity: critical
        failures: 2
        recovery: 2
```

**v1 rules (enforced at config import — the import fails fast on violation):**

- Supported types are `http` and `tcp` only. `type: dns` is **not supported** for internal monitors
  (the DoH resolver is a public service).
- `vpc_binding` is **required** and must name a binding declared under `deploy.vpc`. It must **not**
  be set on `mode: external` monitors.
- SSL/TLS expiry checks are **skipped** for internal monitors (the cert APIs are public and cannot
  inspect private targets), so `ssl: true` is rejected — set `ssl: false` or omit it.
- TCP over VPC is treated as plaintext connectivity.
- For a **service** binding the `target` host:port is ignored (the destination is fixed by
  `service_id`); for a **network** binding `target` is the real private address.

If an internal monitor's `vpc_binding` is missing from the deployed Worker, its checks record a
`down` result with a clear configuration error rather than probing the public network.

#### Internal HTTPS and TLS trust

For an **HTTPS** internal target, Workers VPC validates the origin certificate and trusts **only
publicly-trusted CAs and Cloudflare Origin CA**. A self-signed or internal/private-CA certificate
makes the TLS handshake fail, so `binding.fetch()` throws and the check is recorded `down` with a TLS
error. heartbeatflare cannot relax this — Workers `fetch()` has no "skip verification" option, and the
trust decision lives on the VPC resource (which heartbeatflare only consumes). Options:

- **Prefer `http://`** for the private target. Through an `http`-type VPC Service or a tunnel-backed
  network the request is still encrypted in flight to your network by the tunnel — plaintext-to-origin
  does not mean plaintext on the wire — and there is no certificate to validate.
- For HTTPS to a target with a non-public certificate via a **VPC Service**, set the service's TLS
  verification mode when you create/update it (this is VPC infrastructure, managed outside
  heartbeatflare): `verify_full` (default) → `verify_ca` (skip hostname) → `disabled` (no server-cert
  verification, required for self-signed). For example:

  ```bash
  npx wrangler vpc service create my-service --type http --https-port 443 \
    --tunnel-id <TUNNEL_ID> --cert-verification-mode disabled
  ```

- A **VPC Network** binding has no per-target certificate override, so HTTPS over a network binding
  requires either `http://` or a publicly-trusted / Cloudflare Origin CA certificate on the origin.

### Heartbeat (push) monitors

`type: heartbeat`. A dead-man's switch: instead of the Worker probing a target, your job calls the
Worker. `target` is omitted. Each successful run sends `POST /beat/<monitor-id>` with the token in an
`Authorization: Bearer <token>` header (preferred — see below); if no beat arrives within `interval`,
the scheduler records a miss, and after `failures` consecutive misses it opens an incident. Use it for
cron jobs, backups and queue workers.

```yaml
  - name: Backup job
    type: heartbeat
    mode: external
    visibility: private
    interval: 10m            # the expected beat period
    alerts:
      - condition: "status != up"
        severity: critical
        failures: 1          # open an incident after this many missed intervals
        recovery: 1
```

The monitor name maps to two derived identifiers you never type in YAML but both need:

| Form | Example | Where it's used |
| --- | --- | --- |
| Monitor id (lowercase, hyphenated) | `backup-job` | the beat URL path |
| Worker Secret (uppercase, underscored) | `HEARTBEAT_BACKUP_JOB_TOKEN` | holds the token value |

The token is **not** stored in `config.yaml` or D1 — only the reference `secret:HEARTBEAT_…_TOKEN`
is imported. The value lives in a Worker Secret **generated automatically on deploy**: the
`secrets:sync` step creates a random token for any heartbeat monitor that doesn't already have one
and **prints it once** in the deploy output:

```
=== New heartbeat tokens generated — SAVE THESE NOW (not shown again) ===
  Monitor:  Backup job
  Secret:   HEARTBEAT_BACKUP_JOB_TOKEN = 9f3a…c21
  Beat:     curl -fsS -X POST -H "Authorization: Bearer 9f3a…c21" "https://status.example.com/beat/backup-job"
  (legacy, avoid — logs the token in the URL: curl -fsS -X POST "https://status.example.com/beat/backup-job/9f3a…c21")
```

Cloudflare never shows a secret value again — save it then. Existing tokens are kept across deploys;
to **rotate**, delete the secret in the dashboard (**Workers & Pages → your worker → Settings →
Variables and Secrets**) and redeploy. You can also pre-set your own value via CI env or
`npx wrangler secret put HEARTBEAT_BACKUP_JOB_TOKEN`, and it is used instead of a generated one.

Have the job beat on each successful run:

```sh
curl -fsS -X POST -H "Authorization: Bearer $HEARTBEAT_BACKUP_JOB_TOKEN" "https://status.example.com/beat/backup-job"
```

Prefer the header form: the Workers observability/logs record each invocation's request URL, so a
token in the path (`POST /beat/<monitor-id>/<token>`, still accepted for back-compat) ends up in
those logs. A header isn't part of the logged URL. `X-Heartbeat-Token: <token>` works too, if your
job's HTTP client can't set `Authorization`.

The endpoint is `POST`-only (`405` otherwise), never cached, and not behind Cloudflare Access. It
returns `204` on a valid beat and `404` for an unknown monitor, wrong/missing token or disabled
monitor — so it never reveals whether a monitor exists. Requests are rate-limited per source IP and
per monitor (`429`), and repeated beats well inside the interval are accepted without a D1 write.

### SSL/TLS expiry checks

Certificates are read directly from the TLS handshake of the monitored endpoint (no external
services) by a separate cron every 5 minutes; each certificate is re-checked every 12 h, more often as
it approaches expiry.

| Monitor | Default | Setting |
|---|---|---|
| `type: http`, `https://` target | **on** | `ssl: false` turns it off |
| `type: http`, `http://` target | never | — |
| `type: tcp` | **off** (since 1.4.0) | `ssl: true` when the port speaks TLS directly (e.g. MQTTS 8883). STARTTLS protocols (SMTP 587, …) are not supported |
| Cloudflare-proxied host | — | `ssl: edge`: not probed (Worker sockets cannot reach Cloudflare IPs), shown as *edge-managed*, no alerts |
| dns, heartbeat, `mode: internal` | never | — |

```yaml
- name: Platform MQTTS
  type: tcp
  target: mqtt.example.com:8883
  ssl: true
  ssl_sni: mqtt.example.com   # optional: TLS server name when it differs from the target host
```

Alerts: default warning/critical thresholds adapt to the certificate lifetime (at most 7 days /
1 day; e.g. 24 h / 6 h for a 6-day certificate). An explicit `ssl_expiry < N` rule of a severity
replaces that severity's default and applies literally; with both severities explicit, warning must
be greater than critical. If no certificate could be read for a while (24 h normally, down to 1 h for
critical certificates), a separate "certificate check stale" notification is sent — a failed check
never changes the known certificate or its alerts. SSL incidents are tracked independently from
connectivity incidents.

## `alerts`

Each monitor has one or more alert rules. A rule tracks incidents independently — an SSL incident
does not suppress a connectivity incident and vice versa.

### Alert parameters

Fields:

- `condition` (required): what triggers the alert. See
  [Supported conditions](#supported-conditions).
- `severity` (required): `critical` or `warning`.
- `failures` (required): consecutive failing checks before an incident opens. **Not enforced for
  `latency` conditions** — a latency incident opens on the first over-threshold sample (use
  `cooldown` to damp flapping).
- `recovery` (required): consecutive successful checks before the incident resolves. Likewise not
  enforced for `latency` — the incident resolves on the first sample back under the threshold.
- `cooldown`: minimum pause between two incidents on the same monitor, measured from when the
  previous incident **closed**. Examples: `300s`, `5m`. Default `0`.
- `escalation`: re-send a "STILL DOWN" notification if the incident stays open longer than this
  interval. Examples: `15m`, `2h`. Repeats until resolved. Default: disabled.

### Supported conditions

- `status != 200` (`http`): the response status is outside the monitor's healthy set. That set is
  `expected_status` when configured, otherwise the default `200-399`.
- `connect != true` (`tcp`): TCP connection could not be established.
- `status != up` (`dns`, `heartbeat`): DNS returned no records or timed out; for heartbeat, an
  expected beat was missed.
- `latency >= 500` (`http`, `tcp`): round-trip latency exceeded the threshold in ms. Operators
  `>`, `<`, `>=` and `<=` are supported. Opens an independent latency incident on the first
  breaching sample (`failures`/`recovery` are ignored; use `cooldown` to damp flapping).
- `ssl_expiry < 14` (`http`, `tcp` with `ssl`): days until certificate expiry below the threshold.

## `notification_channels`

Where incident open / resolve / escalation messages are delivered. Four channel types are
implemented:

Supported channel types:

- `slack`: requires `name` and `url`. Slack-compatible incoming webhook; works with Mattermost and
  similar tools. Optional `channel`; use `headers` for auth when a compatible webhook sits behind a
  proxy.
- `webhook`: requires `name` and `url`. Sends a structured JSON payload. Use `headers` for auth.
- `telegram`: requires `name`, `bot_token` and `chat_id`. Uses the Telegram Bot API.
- `email`: requires `name`, `from` and `to`. Uses the Cloudflare Email Workers `send_email` binding.
  On the Free Plan, every
  `to` address must be a verified Email Routing destination address.

```yaml
notification_channels:
  - name: Mattermost
    type: slack
    is_default: true                     # used when a monitor has no per-monitor channel
    url: ${MATTERMOST_WEBHOOK_URL}
    channel: "#alerts"
    headers:
      X-Healthcheck-Token: ${HEALTHCHECK_TOKEN}

  - name: Demo Webhook
    type: webhook
    url: ${DEMO_WEBHOOK_URL}             # create a temporary receiver at webhook.site or Beeceptor
    headers:
      Authorization: Bearer ${DEMO_WEBHOOK_TOKEN}
    is_default: false

  - name: Email
    type: email
    from: noreply@example.com
    from_name: HeartBeat
    to:
      - ops@example.com
    is_default: true
```

**Routing:** per-monitor channels take precedence; channels marked `is_default: true` are the
fallback for monitors that don't name their own.

**Email:** `npm run provision` checks all configured recipients against Cloudflare Email Routing
destination addresses. Missing addresses are created through the API and must be verified from the
Cloudflare confirmation email before mail can be delivered. Deploy continues while verification is
pending; runtime delivery skips unverified recipients with a warning instead of retrying the queue.
`wrangler.jsonc` gets a generated `send_email` binding restricted to the configured senders; recipients
are filtered at runtime against verified Email Routing destination addresses.

**Custom message text:** Slack, Telegram, webhook and email channels can override the notification text
with `templates.down`, `templates.recovered` and `templates.escalation`, and certificate events with
`templates.ssl_expiring`, `ssl_critical`, `ssl_expired`, `ssl_renewed`, `ssl_probe_stale`,
`ssl_probe_recovered`. Supported placeholders: `{monitor}`, `{count}`, `{error}`, `{status}`; certificate
events also `{endpoint}`, `{not_after}`, `{issuer}`, `{days_left}`, `{reason}`.

```yaml
  - name: Ops Webhook
    type: webhook
    url: ${OPS_WEBHOOK_URL}
    templates:
      down: "{monitor} is {status}: {error}"
      recovered: "{monitor} recovered after {count} checks"
```

Common channel fields:

- `name`: human-readable channel name. Also used by monitor-level `notification_channels`; keep it
  stable.
- `type`: one of `slack`, `webhook`, `telegram`, `email`.
- `is_default`: when `true`, this channel receives alerts for monitors that do not define their own
  channel list. Default `false`.
- `templates.down`: optional message text for incident-open notifications.
- `templates.recovered`: optional message text for recovery notifications.
- `templates.escalation`: optional message text for escalation reminders.
- `templates.ssl_*`: optional message text for certificate events (see above).

Type-specific fields:

- `url` (`slack`, `webhook`): incoming webhook URL. Prefer `${VAR}` instead of a literal secret URL.
- `headers` (`slack`, `webhook`): extra HTTP headers for the notification request. Values can use
  `${VAR}` placeholders.
- `channel` (`slack`): optional Slack/Mattermost channel label for display or compatible webhooks.
- `bot_token` (`telegram`): Telegram bot token. Use `${TELEGRAM_BOT_TOKEN}` or similar.
- `chat_id` (`telegram`): Telegram chat, group or channel id. Can be a literal id or `${VAR}`.
- `from` (`email`): sender address allowed by the generated Cloudflare Email binding.
- `from_name` (`email`): sender display name. Defaults to `HeartBeat`.
- `to` (`email`): one verified Email Routing destination address or a list of them.
- `subject_prefix` (`email`): optional prefix for email subjects, for example `[heartbeatflare]`.

### Generic webhook payload

`type: webhook` channels POST JSON:

```json
{
  "monitor": { "id": "example-api", "name": "Example API" },
  "incidentId": "incident-123",
  "status": "error",
  "eventType": "down",
  "count": 3,
  "errorMessage": "Connection refused",
  "message": "🔴 **Example API is DOWN** — 3 consecutive failures: Connection refused",
  "cronTimestamp": 1781395201000,
  "timestamp": "2026-06-14T00:00:01Z"
}
```

`status` is `error` or `recovered` for availability events. Certificate events (`eventType`
`ssl_expiring`, `ssl_critical`, `ssl_expired`, `ssl_renewed`, `ssl_probe_stale`,
`ssl_probe_recovered`) use `warning` (expiring, stale), `error` (critical, expired) or `recovered`, and
add a `certificate` object: `endpoint`, `notAfter`, `issuer`, `remainingMs`, `lastSuccessAt`,
`reason`, `renewed`.

`errorMessage`, `message`, `certificate` and `cronTimestamp` are optional. Use `headers` for authentication,
e.g. `Authorization: Bearer ${DEMO_WEBHOOK_TOKEN}`.

## `auth` (optional)

Enables Cloudflare Access JWT verification for the `/private` page. **This block is optional** —
without it, `/public` works and `/private` falls back to the public-only view.

```yaml
auth:
  provider: cloudflare_access
  team_name: "${CLOUDFLARE_ACCESS_TEAM_NAME}"
  aud: "${CLOUDFLARE_ACCESS_AUD}"
```

The Access application itself is created manually in the Cloudflare dashboard and **must be scoped
to the `/private` path** — see [Cloudflare Access for `/private`](DEPLOYMENT.md#cloudflare-access-for-private)
in the deployment guide. `team_name` and `aud` are `${VAR}` placeholders resolved from Worker
secrets at runtime (see [Secrets](#secrets-and-var-placeholders)).

Fields:

- `provider` (required): must be `cloudflare_access`.
- `team_name` (required): Zero Trust team name, usually the label before `.cloudflareaccess.com`;
  use `${CLOUDFLARE_ACCESS_TEAM_NAME}`.
- `aud` (required): Access Application AUD tag from the Cloudflare dashboard; use
  `${CLOUDFLARE_ACCESS_AUD}`.

## `maintenance`

Announce planned work with an optional top-level `maintenance:` list. While a window is active the
affected monitors are **not probed** (no false incident, uptime unaffected) and the status page
shows a banner. Times are ISO 8601 UTC. Omit `monitors:` for a global window covering everything.

```yaml
maintenance:
  - title: "Database migration"
    body: "Upgrading the primary Postgres cluster."
    starts_at: "2026-06-20T02:00:00Z"
    ends_at: "2026-06-20T04:00:00Z"
    monitors: [Example API]    # omit for all monitors
```

Windows are imported into D1 by `config:import` like everything else — declaring one is a config
change (commit + deploy). Removing a window from YAML deletes it.

## `deploy.vpc` (internal monitors)

> **Beta.** [Cloudflare Workers VPC](https://developers.cloudflare.com/workers-vpc/) is in beta; its
> API/config may change. Verify the current Cloudflare docs before relying on it in production.

`mode: internal` monitors probe **private** targets through a Workers VPC binding instead of the
public internet. heartbeatflare only *consumes* pre-existing VPC resources by id/binding — it never
provisions Networks, Services, Tunnels, routes, CIDRs, or Zero Trust policies. Manage those through
the Cloudflare dashboard, Terraform, or a dedicated infrastructure repo.

```yaml
deploy:
  name: status
  vpc:
    networks:                      # tunnel-backed VPC Networks → generated as wrangler vpc_networks
      - binding: DEMO_NETWORK
        tunnel_id: ${DEMO_TUNNEL_ID}
        # remote: true             # opt in only when testing the real VPC resource locally; default false
    services:                      # scoped VPC Services → generated as wrangler vpc_services
      - binding: DEMO_SERVICE
        service_id: ${DEMO_VPC_SERVICE_ID}
```

- A monitor selects a binding by name via [`vpc_binding`](#internal-monitors-mode-internal).
- **Networks** give broad access to any target reachable through a Cloudflare Tunnel; the monitor's
  `target` host:port is the real private address. Cloudflare Mesh (`network_id: cf1:network`) is
  **not supported in v1** — tunnel-backed networks only (use `tunnel_id`).
- **Services** scope access to a single private host:port fixed by `service_id`. For a service the
  monitor's `target` host:port is **ignored** for routing (it only sets the HTTP `Host` / TLS SNI);
  only the path matters.
- **Network risk:** a tunnel-backed `vpc_networks` binding exposes the Worker to whatever the
  `cloudflared` connector can reach from its runtime environment. In Kubernetes, that can include
  other `*.svc.cluster.local` services, ClusterIP services in other namespaces, pod IPs, node/internal
  networks, kube-dns, and possibly the Kubernetes API unless egress is restricted. Prefer
  `vpc_services` for a fixed target. If you use `vpc_networks`, add Kubernetes NetworkPolicy or
  equivalent firewall rules around the `cloudflared` connector so it can reach only the intended
  private services plus required DNS/Cloudflare egress.
- Resource ids (`tunnel_id`, `service_id`) are account/environment specific — provide them via
  `.env` locally and CI env/secrets in deployment, referenced as `${VAR}` placeholders. Unlike
  `headers` (`PROBE_HEADERS`, resolved at probe runtime), VPC ids are substituted at
  **`wrangler.jsonc` generation time** because a binding needs a literal id at deploy time. Binding
  names are not secret and may stay in `config.yaml`. In local mode an unset `${VAR}` simply omits
  that binding (so dev/test never fail on absent infrastructure ids); a deploy fails fast.

Fields:

- `networks[].binding` (required): Worker binding name referenced by a monitor's `vpc_binding`.
  Unique across networks and services.
- `networks[].tunnel_id` (required): Cloudflare Tunnel UUID, or `${VAR}`. `network_id` / Mesh is
  unsupported in v1.
- `networks[].remote`: use the remote resource during local dev. Default `false`; set `true` only
  when intentionally testing real VPC connectivity with Cloudflare credentials.
- `services[].binding` (required): Worker binding name referenced by a monitor's `vpc_binding`.
  Unique across networks and services.
- `services[].service_id` (required): VPC Service UUID, or `${VAR}`.
- `services[].remote`: use the remote resource during local dev. Default `false`; set `true` only
  when intentionally testing real VPC connectivity with Cloudflare credentials.

## `deploy.placement` (Workers placement)

[Cloudflare Workers placement](https://developers.cloudflare.com/workers/configuration/placement/)
controls *where* your Worker runs. By default a Worker runs in the Cloudflare data center closest to
the request; placement hints can instead run it closer to your back-end so multi-round-trip requests
are faster. `deploy.placement` is emitted verbatim as the generated `wrangler.jsonc` `placement`
object — no transformation.

There are two forms, matching Wrangler's own `placement` schema. **Smart Placement** lets Cloudflare
pick the location from observed latency:

```yaml
deploy:
  name: status
  placement:
    mode: smart   # or "off" to disable placement
```

An **explicit hint** pins placement to a specific location — set *exactly one* of `region` or
`hostname`. `mode` is optional here (Wrangler accepts the hint on its own); if you do set it, it must
be `targeted`:

```yaml
deploy:
  name: status
  placement:
    region: aws:eu-central-1   # OR hostname: api.example.com
```

Fields:

- `mode`: `smart` enables
  [Smart Placement](https://developers.cloudflare.com/workers/configuration/placement/#smart-placement)
  (Cloudflare moves the Worker toward the back-end APIs it observes the highest latency to); `off`
  disables placement; `targeted` is the explicit-hint mode. Required for the Smart Placement form;
  optional when a `region`/`hostname` hint is given.
- `region`: a cloud-region placement hint, e.g. `aws:eu-central-1`. AWS, GCP, and Azure region
  identifiers are supported; the Worker runs in the Cloudflare data center with the lowest latency to
  that region. Mutually exclusive with `hostname`.
- `hostname`: a layer-7 (HTTP) backend hostname used as a placement hint for single-homed
  infrastructure (not suitable for anycast/multicast resources). Mutually exclusive with `region`.

`region` and `hostname` cannot be combined, and cannot be set under `mode: smart`/`off`. These values
are not secret and stay as literals in config — they are not `${VAR}`-substituted.

## Public endpoints

- `/public`: public status page, public monitors only.
- `/feed.xml`: Atom 1.0 feed of public incidents and maintenance windows.
- `/badges`: public badge gallery with rendered previews, direct SVG URLs, Markdown snippets and
  HTML snippets for the overall site badge and every public monitor.
- `/badge.svg`: overall site badge — the worst status across all public monitors (outage > degraded >
  operational). The label defaults to `site.title` (falling back to `HeartbeatFlare`); `?label=`
  overrides it.
- `/badge/<monitor>.svg`: SVG status badge for a public monitor. `?label=` overrides the left text.
  Private or unknown monitors return 404.
- `POST /beat/<monitor-id>` (token via `Authorization: Bearer` or `X-Heartbeat-Token` header,
  preferred) or `POST /beat/<monitor-id>/<token>` (legacy, token in the path): heartbeat ingest.
  Returns `204` on success and `404`/`405`/`429` otherwise. It is not cached and is not behind
  Access. See [Heartbeat monitors](#heartbeat-push-monitors).

`<monitor>` is the stored monitor id (derived from the monitor name at import time). Use `/badges`
on your deployed Worker to copy ready-to-use embed snippets. A direct Markdown badge looks like:

```markdown
![status](https://status.example.com/badge/example-api.svg)
```

The `/private` status page shows private monitors. The optional Infrastructure Usage page is at
`/usage`; it requires a verified Cloudflare Access session (see [`auth`](#auth-optional)).

## Secrets and `${VAR}` placeholders

Sensitive values — webhook URLs, tokens, Access identifiers — never go into `config.yaml` or D1 as
literals. Reference them as `${VAR}` placeholders; the Worker resolves the actual value from its
environment (Cloudflare Worker Secrets) at send time.

```
config.yaml   url: ${MATTERMOST_WEBHOOK_URL}        (placeholder)
      ↓ config:import
D1            notification_channels.configuration = {"url": "${MATTERMOST_WEBHOOK_URL}", ...}
      ↓ at send time
Worker        value = resolve(env, "${MATTERMOST_WEBHOOK_URL}")
```

A D1 dump therefore contains placeholders, not credentials. The `secrets:sync` deploy step discovers
every `${VAR}` referenced in `config.yaml` and pushes the matching secrets to the Worker — so adding
`url: ${MY_NEW_HOOK}` just means providing `MY_NEW_HOOK` as a CI secret or `wrangler secret put`.
For how secrets are supplied and synced, see [Runtime Worker secrets](DEPLOYMENT.md#runtime-worker-secrets)
in the deployment guide.

Two placeholder timings matter:

- Notification channels, `auth`, HTTP probe `headers` and Telegram tokens are resolved at runtime.
  The Worker can read Worker Secrets while handling requests, probes and queue messages.
- `deploy.vpc` resource ids are resolved while generating `wrangler.jsonc`. VPC bindings require
  literal resource ids before the Worker is deployed.

## Import semantics

`config:import` runs on every deploy and is idempotent.

**Owned by import (config tables):** `monitors`, `alert_rules`, `notification_channels`,
`monitor_notification_channels`.

**Never touched (runtime tables):** `monitor_state`, `monitor_executions`, `incidents`,
`notification_deliveries`.

**Deletion:** removing a monitor from YAML sets `monitors.enabled = false` (soft delete) — runtime
history and open incidents are preserved. Removing a maintenance window deletes it.

## Full example

A complete, deployable starter lives in [`config.example.yaml`](../config.example.yaml) at the repo
root — copy it to `config.yaml` and edit.
