# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-11-29

Certificate expiry is now read directly from the TLS handshake of the monitored endpoint
([#78](https://github.com/HSGiGa/heartbeatflare/issues/78)). The external sources were broken:
ssl-checker.io's domain expired and crt.sh lags behind, so stored expiry dates went stale and
alerts fired for certificates that had long been replaced.

### Breaking

- **`type: tcp` monitors no longer check certificates by default.** Before 1.4.0 they checked the
  host's port-443 certificate, which says nothing about MQTT, RTMP or other services. Set
  `ssl: true` on tcp monitors whose port speaks TLS directly (e.g. MQTTS 8883); the import prints a
  note for every tcp monitor affected. STARTTLS protocols are not supported.
- Certificate alerts are separate events (`ssl_expiring`, `ssl_critical`, `ssl_expired`,
  `ssl_renewed`, `ssl_probe_stale`, `ssl_probe_recovered`) instead of "DOWN — 1 consecutive
  failure". Webhook payloads use `status: warning` for expiring/stale certificates and carry a
  `certificate` object.

### Added

- Native certificate probe (rustls in WebAssembly over `cloudflare:sockets`) on its own
  `*/5 * * * *` cron: TLS 1.2 and 1.3, RSA and ECDSA, SNI, the monitor's real port, expired and
  self-signed certificates reported as-is. New `certificate_state` table (migration 0005).
- Adaptive scheduling (12 h normally, down to 15 min for critical certificates) and thresholds that
  scale with the certificate lifetime (≤ 7 d warning / ≤ 1 d critical; explicit `ssl_expiry < N`
  rules apply literally).
- Renewal confirmation: a newer certificate must be seen twice before it replaces the known one, so
  load-balanced backends with different certificates do not flap.
- "Certificate check stale" incidents when no certificate could be read for too long; a failed check
  never changes the known certificate or its alerts.
- `ssl: edge` for hosts whose certificate is managed by a proxy/CDN edge (e.g. Cloudflare-proxied
  hosts, which Worker sockets cannot reach); `ssl_sni` to override the TLS server name.
- Status page badge shows `cert unknown` / `cert stale` / `edge-managed` / name mismatch;
  `/api/status` adds `state.certificate`.
- `CERT_PROBE_MODE` var (`active` | `off`) to switch certificate monitoring off without a code change.

### Removed

- ssl-checker.io and crt.sh lookups. Open certificate incidents from the old path are resolved by
  the first successful native check (one "SSL OK" notification each) — or closed silently on import
  when certificate checks are off for that monitor.

### Changed

- Import disables explicit alert rules that were removed from the YAML.

### Notes

- A cold certificate probe uses roughly 14–28 ms CPU, above the Free plan's 10 ms per invocation.
  This runs in its own cron invocation and is accepted; watch CPU and exceeded-CPU errors for the
  `*/5` trigger in Workers analytics.

## [1.3.5] - 2026-07-24

### Fixed

- **Rate limiters shared across deployments** ([#63](https://github.com/HSGiGa/heartbeatflare/issues/63)):
  a Workers Rate Limiting binding's `namespace_id` is account-global — bindings sharing an id, even on
  other Workers in the same account, share the same counters — but `wrangler.template.jsonc` shipped
  fixed literals (`1001`/`1002`/`1003`). Two heartbeatflare deployments in one Cloudflare account
  therefore silently shared their `/beat` and public-read rate-limit budgets. `namespace_id` is now
  generated per deployment from `deploy.name` plus the binding name (FNV-1a, masked to a positive
  31-bit integer), matching how D1/queue names already derive from `deploy.name`. No Cloudflare
  resources are provisioned and no manual migration is needed; the first deploy moves onto fresh
  counters and the old ones age out.

## [1.3.4] - 2026-07-24

### Fixed

- **Stale anonymous status page after login** ([#60](https://github.com/HSGiGa/heartbeatflare/issues/60)):
  after signing in via Cloudflare Access, navigating back to `/public` no longer shows the cached
  anonymous view until a hard refresh. The cacheable HTML surfaces (`/public`, `/badges`) now send
  `public, s-maxage=60, max-age=0, must-revalidate` — the edge/CDN still absorbs spikes while
  browsers revalidate every navigation. `/public` also redirects authenticated visitors to
  `/private`, gated on a cheap token-presence check so anonymous traffic stays D1-free and
  edge-cache-protected.

## [1.3.3] - 2026-07-21

### Added

- **Configurable HTTP status policy** ([#59](https://github.com/HSGiGa/heartbeatflare/pull/59)): the
  default healthy range is now `200-399` (2xx and 3xx), and a new per-monitor `expected_status`
  overrides it (`"200"`, `"200-204"`, `"2xx"`, or a list `[200, 301]`), replacing the old 2xx-only
  check.
- **HTTP body/string match** ([#59](https://github.com/HSGiGa/heartbeatflare/pull/59)): a new
  http-only `body_match` asserts a substring in the first ~8 KB of the response body, read only when a
  match string is configured. Probes do not follow redirects, so point `body_match` monitors at the
  final URL.

### Fixed

- **Latency alerts now fire** ([#59](https://github.com/HSGiGa/heartbeatflare/pull/59)): `latency >= N`
  conditions were parsed without a metric name, stored as connectivity rules and never evaluated
  against the threshold. They are now routed to an independent `latency` incident class — an
  over-threshold sample opens an incident, a sample back under threshold resolves it, and `cooldown`
  damps flapping.

## [1.3.2] - 2026-07-05

### Security

- **Heartbeat token no longer required in the URL.** `POST /beat/<monitor-id>` now accepts the token
  via an `Authorization: Bearer <token>` or `X-Heartbeat-Token` header, so it doesn't land in Workers
  Logs/observability via the invocation's logged URL. The legacy `POST /beat/<id>/<token>` form is
  still accepted for back-compat; `secrets:sync` and the docs now print the header form as the
  default.
- **Public read endpoints hardened against cache-busting.** The edge-cache key for `/public`,
  `/feed.xml`, `/badges`, `/badge.svg`, `/badge/*.svg`, `/api/status` and `/api/history` now only
  retains each route's known query params, so an arbitrary/junk query string can no longer force a
  fresh, D1-backed render on every request. `/api/history` pagination is clamped to the last real
  page, and the badge `label` param is capped at 100 characters. A new per-IP rate limiter
  (`READ_IP_RATE_LIMITER`, 120 req/min) backstops every cache miss — most relevant on `*.workers.dev`
  deployments, where the Cache API is a no-op and every request would otherwise reach D1 directly. See
  the new "Hardening the public read endpoints" section in `docs/DEPLOYMENT.md`.

## [1.3.1] - 2026-06-22

### Added

- **Workers placement configuration** ([#48](https://github.com/HSGiGa/heartbeatflare/issues/48)):
  `deploy.placement` is emitted as the generated Wrangler `placement` object — Smart Placement
  (`mode: smart`/`off`) or an explicit `region`/`hostname` hint (mutually exclusive; `mode` optional).
  Validated at config import and wrangler generation. Bundled Wrangler bumped to 4.103.0.
- **Tunnel status for Workers VPC Services** ([#47](https://github.com/HSGiGa/heartbeatflare/pull/47)):
  the Infrastructure Usage page resolves each VPC Service's backing Cloudflare Tunnel and shows its
  health.

### Changed

- **Consolidated tunnel status on the Usage page** ([#50](https://github.com/HSGiGa/heartbeatflare/issues/50)):
  a tunnel's health is shown once in a single table alongside the Workers VPC binding(s) that use it,
  replacing the duplicated "Cloudflare Tunnels" and "Workers VPC Networks" tables. A VPC service with
  no resolvable backing tunnel is clearly marked rather than shown with a misleading status/ID.

## [1.3.0] - 2026-06-21

### Added

- **Dedicated `/usage` page** — Infrastructure Usage moved off the status page to an Access-gated
  `/usage` page (D1, Workers, queues, email-routing, 24-hour trends, and Cloudflare Tunnel state for
  configured Workers VPC networks). Returns `403` without a verified session.
- **Scheduler staleness & capacity alarms** ([#45](https://github.com/HSGiGa/heartbeatflare/issues/45)):
  a red status-page banner + `scheduler.stale` log when the cron is wedged, and an amber
  "N monitors behind their interval" banner + `scheduler.behind` log when monitors lag the per-tick
  probe cap. `npm run config:import` warns when configured intervals exceed scheduler capacity.

### Changed

- **Bounded in-cron checks (Free-plan fix, [#45](https://github.com/HSGiGa/heartbeatflare/issues/45)).**
  The scheduler probes a small number of monitors per cron tick (`MAX_CHECKS_PER_RUN`, default 3, with
  `MAX_CONCURRENT_CHECKS` 2) directly, instead of all monitors at once — bounding per-invocation CPU
  under the Free 10 ms limit (measured p99 ≈ 3 ms vs the old ~17 ms). Checks no longer use Queues
  (Free Queues cap at 10k ops/day); the queue now carries notifications only. Effective check cadence
  under overload is ~⌈demand ÷ capacity⌉× the configured interval.

## [1.2.5] - 2026-06-21

### Added

- **Expanded Infrastructure Usage block** on the private status page ([#31](https://github.com/HSGiGa/heartbeatflare/issues/31)):
  live Cloudflare metrics built on verified GraphQL datasets / REST endpoints —
  - D1 (reads/writes/storage as % of plan) and Workers (requests/errors/subrequests).
  - Queue operations (write/consume), scoped to the worker's notifications queue via a
    deploy-time-resolved `QUEUE_ID` and grouped by the `actionType` dimension.
  - Email Routing destination status (verified vs pending; pending recipients are silently
    dropped at send time, now surfaced with a warning).
  - Workers VPC network health from the backing Cloudflare Tunnel status.
- **Usage visualization** — an at-a-glance summary strip, 24h sparklines on the budget cards,
  explicit percentages, status pills, and email-address chips. All dynamic strings HTML-escaped.

### Changed

- Optional usage datasets are fetched as independent requests and degrade to `null` without
  taking down the core D1/Workers block.

## [1.2.4] - 2026-06-20

### Added

- **Configurable status page title** — a new optional `site.title` in `config.yaml` sets the heading
  shown in the page header and the browser tab, replacing the default `HeartbeatFlare`. Baked into
  the deploy as the `SITE_TITLE` var.
- **Overall site badge** — `/badge.svg` renders a single badge summarising every public monitor
  (precedence: outage > active global maintenance > degraded > operational). The label defaults to
  `site.title`; `?label=` overrides it. It also appears on the `/badges` gallery.
- **Footer version link** — the status page footer now shows a GitHub-marked link to
  `heartbeatflare v<deployed version>` (from `package.json`, exposed as the `APP_VERSION` var) and a
  "Built with Claude and Codex" credit alongside the existing Cloudflare Workers link.

### Changed

- **Status badges restyled to the flat GitHub/Shields.io look** — accurate padding, a 12px
  vertically-centred logo, crisp `geometricPrecision` text pinned via `textLength`, lowercase status
  words, and a purple `maintenance` colour.

## [1.2.3] - 2026-06-20

### Fixed

- **History month navigation skips months without incidents** — the History tab's month navigator
  no longer steps into months that never had incidents. The `/api/history?month=` response now
  reports the months that actually have incidents, and the ← / → arrows navigate only within that
  list (the current month is always included), disabling at the ends.
  ([#35](https://github.com/HSGiGa/heartbeatflare/issues/35))

## [1.2.2] - 2026-06-20

### Added

- **History tab: month navigation with day-grouped timeline** — the History tab now shows a month
  navigator (← previous month | current month | next month →) instead of page-by-page pagination.
  Incidents within each month are grouped under day-section headers so the date appears once per day
  rather than repeating on every card. ([#33](https://github.com/HSGiGa/heartbeatflare/issues/33))

## [1.2.1] - 2026-06-19

### Changed

- **Status page uptime bars are easier to read** — daily uptime bars are now taller, and warning/error
  segments have a larger minimum visible height so short degraded periods stand out more clearly.

### Fixed

- **Slack-compatible notification headers validate correctly** — `type: slack` channels now accept
  `headers` in `config.schema.json`, matching the runtime support used by Slack-compatible webhooks
  behind an authenticated proxy. ([#30](https://github.com/HSGiGa/heartbeatflare/issues/30))

## [1.2.0] - 2026-06-18

### Added

- **Email notifications via Cloudflare Email Service** — `type: email` is now a first-class
  notification channel, configured with `from`/`from_name`/`to` (plus optional `subject_prefix` and
  custom `templates`) instead of SMTP. `npm run provision` creates and verifies Email Routing
  destination addresses, `npm run wrangler:generate` emits a restricted `send_email` binding scoped to
  the configured senders and recipients, and delivery goes through `env.EMAIL.send()` with outcomes
  recorded in `notification_deliveries`. On the Cloudflare Free Plan every recipient must be a verified
  Email Routing destination address. ([#27](https://github.com/HSGiGa/heartbeatflare/issues/27))

### Changed

- **Email channel config replaces SMTP fields** — `server`/`port`/`username`/`password` are no longer
  accepted on `type: email` channels; existing SMTP-shaped email config must be migrated to the
  Cloudflare Email Service shape.

## [1.1.2] - 2026-06-18

### Changed

- **Uptime bars reflect daily proportion, not incidents** — each 90-day bar is now a vertical stack
  sized by the day's `avg_up`: a green base for the healthy portion plus an amber (degraded) or red
  (below 75% uptime) segment for the rest. Incidents no longer repaint the bar — they remain in the
  tooltip only — so a short warning on an otherwise healthy day no longer marks the whole day as
  degraded. The down segment is floored to a few pixels so a tiny outage (e.g. 99.9%) stays visible.
  No schema or query changes. ([#23](https://github.com/HSGiGa/heartbeatflare/issues/23))
- **Incident tooltip shows time range** — hovering a day's bar now shows each incident's start–end
  clock time (UTC), e.g. `3:45 PM – 6:15 PM UTC`, alongside the existing duration and reason.

## [1.1.1] - 2026-06-18

### Fixed

- **History scope on `/public`** — a logged-in user's History tab no longer loads private incidents on
  the public page. Scope is now a function of the route (`/public` requests `scope=public`, `/private`
  requests `scope=all`) instead of being inferred from the session cookie. `/api/history` still enforces
  the session fail-closed: `scope=all` returns private data only with a valid session, otherwise it
  degrades to public. ([#20](https://github.com/HSGiGa/heartbeatflare/issues/20))

## [1.1.0] - 2026-06-17

### Added

- **Internal monitors via Cloudflare Workers VPC (beta)** — `mode: internal` HTTP/TCP monitors probe
  **private** targets through a configured Workers VPC binding instead of the public internet.
  Declare bindings under `deploy.vpc` (tunnel-backed `networks[]` and scoped `services[]`, with
  resource ids supplied as `${VAR}` placeholders resolved at deploy time), and point a monitor at one
  via `vpc_binding`. External monitors are unaffected. An **Internal** badge marks these monitors on
  the status page.
- v1 limits, enforced at config import: internal monitors are `http`/`tcp` only (no `dns`), SSL-expiry
  checks are skipped (`ssl: true` rejected), and Cloudflare Mesh (`network_id: cf1:network`) is out of
  scope — tunnel-backed networks only. heartbeatflare consumes pre-existing VPC resources by
  id/binding and never provisions Networks, Services, or Tunnels.

## [1.0.0] - 2026-06-16

First stable release. A serverless uptime monitor and status page that runs entirely on the
Cloudflare free tier — a single Worker probes targets every minute, tracks incidents, sends
notifications, and serves public/private status pages.

### Added

- **Monitors** — HTTP/HTTPS, TCP, DNS, and heartbeat (push) checks with per-monitor intervals
  (60s minimum).
- **Custom HTTP probe headers** — `type: http` monitors can send custom request headers with
  `${VAR}` substitution from Worker secrets, resolved at probe time; a missing secret fails the
  check without leaking the placeholder. Every HTTP probe sends a fixed
  `User-Agent: heartbeatflare/1.0` for log identification (config cannot override it).
- **Status pages** — public and private views with 90-day uptime bars, latency sparklines, and
  incident history; the private view is gated by Cloudflare Access.
- **Incident management** — independent connectivity and SSL-expiry incidents, with
  failure/recovery thresholds, cooldowns, and escalation re-notifications.
- **Notifications** — Slack-compatible webhooks, generic webhooks, and Telegram, delivered through
  Cloudflare Queues with retry.
- **Maintenance windows**, an Atom feed (`/feed.xml`), and embeddable SVG status badges.
- **Configuration as code** — monitors, alerts, and channels in one `config.yaml`; CI provisions the
  D1 database and notification queue automatically.

[1.1.0]: https://github.com/HSGiGa/heartbeatflare/releases/tag/v1.1.0
[1.0.0]: https://github.com/HSGiGa/heartbeatflare/releases/tag/v1.0.0
