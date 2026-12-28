# market-data

The read side of **Chance**: market lists and price history per tenant.

It consumes the events of the other services, keeps a read model of them per tenant and serves it over HTTP.

Each tenant is set up when `tenants` announces it, and markets and trades arrive from `markets` and `trading`. The three
publishers are independent, so their events may come in any order and more than once.

## What it does

- Lists a tenant's markets with their current prices, newest first in pages, or the ones a page asks for by id.
- Shows one market, after a given trade when the client has just made one.
- Gives the price history of a market in buckets of 1 minute to 1 day, for a chart.
- Answers the list, one market and the history as GraphQL queries too.
- Rebuilds that read model from the events it has kept, while it goes on running (see
  ["Rebuilding the read model"](#rebuilding-the-read-model)).

The figures trail a trade by the time its event takes to arrive.

## API

[`contracts/openapi.yaml`](contracts/openapi.yaml) describes it, with an example of every answer.

| Method and path | Answers |
|---|---|
| `GET /v1/market-data/markets` | A page of the markets, or those named in `ids` |
| `GET /v1/market-data/markets/{marketId}` | One market |
| `GET /v1/market-data/markets/{marketId}/history` | Its price history |
| `POST /v1/market-data/graphql` | The same three reads as [GraphQL](#graphql) queries |

A request needs a token of the identity provider. Traders and tenant admins read everything of their own tenant, also
while it is suspended; a `platform-admin` reads no tenant's data. A tenant that is not set up here yet, or
has been removed, answers `503 tenant_not_ready`, and so does one whose schema cannot be upgraded because a table is
busy, or is gone.

The identity provider's signing keys are fetched again every ten minutes and kept for up to an hour while that fails, so
a restart of the provider rejects nobody it has signed a token for. After that hour, and for a token signed with a key
the service has not seen, the answer is `503 identity_provider_unavailable`.

### GraphQL

`POST /v1/market-data/graphql` answers the queries `markets`, `market` and `history`
([`contracts/graphql/schema.graphql`](contracts/graphql/schema.graphql)) over the use cases of the REST routes, with the
same tokens and tenant rule. mercurius runs them.

```graphql
{
  markets(status: OPEN, first: 10) {
    items { marketId question currentPriceYesMicro }
    pageInfo { hasNextPage endCursor }
  }
}
```

A market has a `history(interval, first)` field too: the first page of its price history, with the rules and errors of
the `history` query. The histories asked for with the same arguments are one read of the database (a mercurius loader),
so a page of charts does not cost a query for every market; `GetHistory` serves both.

A failure is a GraphQL error whose `extensions` hold the `code` and `status` of the REST problem, with its other members
(`fields`, `lastTradeSequence`, `maxPoints`, `retryAfterSeconds`). A field that fails is null and the rest of the query
still answers, with `200`. A request that cannot run is refused with its own status and no `data`: the token checks,
a body that is not one query (no batching), a text that does not parse (`graphql_syntax_error`) or does not fit the
schema (`graphql_validation_failed`), and `405 method_not_allowed` for any method but `POST`. An unexpected error is
`internal_error` with a fixed text; what happened is in the log.

One request can ask for much more than a REST one, so a query is also refused, with `400`, before it runs:

- **Depth** (`depth_limit_exceeded`): more than `GRAPHQL_MAX_DEPTH` levels of nested fields.
- **Cost** (`complexity_limit_exceeded`): more than `GRAPHQL_MAX_COMPLEXITY`. Every field costs 1, a query of the root
  costs 20 more, as does the history of a market, and what is under `items` or `buckets` costs once per row asked for
  (`first`, or the number of `ids`). A page costs at least its rows, whatever it selects of them.
- **Reads** (`complexity_limit_exceeded`): more than 20 queries of the root and histories of markets, each alias counted.
  They run side by side, and all requests share the connections to the database.
- **Size** (`complexity_limit_exceeded`): more than 200 fields and fragment spreads in the document, since the work of
  validating it grows with their square. The query text is at most 10 000 characters.
- **Introspection** (`introspection_disabled`), unless `GRAPHQL_INTROSPECTION` is on, as it is in a local run. No IDE is
  served anywhere.

## Units

As in the other services (ADR-055), every quantity is an exact integer in micro-units and its JSON field ends in
`Micro`. A price is **microcredits per share of YES**, `10000` (0.01) to `990000` (0.99); the NO price is always
`1000000` minus it. A volume is microcredits traded (1 credit = 1 000 000). Sums are checked, never floating point. A
trade's price is accepted as trading's contract publishes it (any integer of the range); a market's starting price,
which markets sends as a decimal with two places, is converted exactly.

trading publishes a sale of shares as the buy of the other side that it amounts to, with `kind: sale`. It is read like
every trade: the price is `yesPriceMicro` and the volume `costMicro`, which is the cost of that buy and not what the
seller received.

An event that PostgreSQL could not store (a NUL character or half a surrogate pair anywhere in it, or nesting beyond 32
levels) is not kept for its tenant. A time whose year in UTC is outside 0000 to 9999 makes an event unreadable.

## Events

Three durable JetStream consumers named `market-data` read the streams from the oldest message they hold:

| Stream | Subjects | What happens |
|---|---|---|
| `TENANTS` | `chance.tenants.TenantCreated.*` | The tenant gets its schema. A message that cannot be used is reported and skipped |
| `MARKETS` | `chance.markets.>` | Every event is logged, share links included; opening, closing and resolution are also projected |
| `TRADING` | `chance.trading.TradeExecuted.*` | Logged and projected |

A message is acknowledged after the database commit. One that fails is delivered again after 5 seconds, and on its
twentieth failed delivery it is parked; one that no delivery could store is parked at once, and so is the event of a
tenant whose schema is gone. A failure because the
database was busy or away never parks, however often the event was delivered, but it counts as a delivery: after a long
outage the first failure of another kind parks the event. A parked message goes to
`shared.parked_events` and is acknowledged, so it holds nothing back. All replicas share the consumers. A stream that
does not exist yet is waited for. A consumer or stream that vanishes ends the reading, and the consumer is made again; it
reads the stream from its oldest message once more, and what was handled before changes nothing; parked messages are tried again. The inbox of processed
event ids is purged after 31 days, a day more than the publishers keep their messages.

Some faults only a person can end. Each is one line of level error with `needsPerson: true`, on which an alert can
listen: a parked message, an event that was kept although this version cannot read it, a `TenantCreated` that cannot be
used, a consumer that the broker refuses (once until it reads again), and what ["After a restore"](#after-a-restore) and
["The read model"](#the-read-model) name.

A parked message is known by its stream and sequence number. After a stream was created anew the numbers start again, so
resolve and delete the old rows of `shared.parked_events` then (`npm run parked` lists them): a new message with the
number of an old row cannot be parked and keeps coming back.

## The read model

Each tenant has a PostgreSQL schema of its own, so a query cannot reach another tenant's rows. In it:

- `consumed_events` holds every consumed event as it arrived, append-only and never purged. It is what a rebuild reads.
- `market_summaries` and `price_points` are the read model, in numbered versions. `projection_checkpoints` says which
  version is active; a rebuild fills a second one beside it and then switches (ADR-058). Every read finds the active
  version within its one statement.

`applyToVersion` is the only code that writes an event into the read model. An event is logged and projected in one
transaction, and the unique event id of `consumed_events` turns a repeat away. The inbox does not: it is shared by all
tenants, so it still names what a tenant restored from a backup has lost. A tenant whose first market event arrives before its `TenantCreated` gets its schema there and then. An
event that the inbox already has does not do that: its tenant was removed, and a repeat must not bring it back. An event
that was never recorded cannot be told from the first one of a new tenant, so it does set the schema up. The history is
bucketed in SQL as `toCandles` buckets it, and the PostgreSQL store and an in-memory store pass the same tests. The
schema `shared` holds the tenant registry, the inbox of processed events and the parked messages.

The SQL is in [`migrations`](migrations): `shared` once, `tenant` once for every tenant schema. An applied file never
changes. A migration waits at most 2 seconds for a table lock and then fails, so that it never holds up other queries
for longer. What fails for one tenant holds up no other: they are migrated before the run counts as failed. The start
still counts it as failed, so a fault that lasts (a file that was changed, a script that a schema refuses) ends the
process after the last of its 20 attempts, and Kubernetes starts it again. A registered tenant whose schema is gone
(dropped by hand, or half a restore) gets no new one: it would look like a tenant without any markets. One line of level
error with `needsPerson: true` names the schema, and the others are served. During an update the version before may give a new tenant its
schema without the newest files, so all schemas are looked through again 30 s, 2 min and 10 min after the start
([`schema-recheck.ts`](src/adapters/postgres/schema-recheck.ts)).

A market resolved `INVALID` was cancelled and no side won. Its `outcome` says so, and its current price stays the last
trade's, else the starting price.

## Rebuilding the read model

`replay` projects a tenant's `consumed_events` into a new version of the read model, next to the one that is read. It is
how a change to the projection rules, or an event that an older version could not read, reaches the stored data.

1. It builds version N+1 in batches. A batch holds off the tenant's live events while it runs, so it is at most
   `--batch-size` events or about a second long. Events that arrive meanwhile are written to both versions.
2. It compares the two versions, market by market, which holds off the tenant's live events. One that waits 22 s for it
   fails and comes again, as often as it takes.
3. One transaction switches every read to the new version. No read ever sees half of one.
4. It deletes the old version's rows, unless the two differed: the old ones then stay to be compared until the next run.

A run that is stopped continues from its last batch when started again. A logged event that a projection needs but this
version cannot read holds the switch (`"outcome":"held"`): fix the reader and run it again, which reads the log from the
start, or pass `--allow-unreadable` to switch without those events.

A version without the outcome `INVALID` keeps such a resolution as an event it cannot read, and its market stays closed.
Run `replay` once after the update if one arrived before all Pods were new.

## Commands

A command needs the built code (`npm run build`) and `DATABASE_URL`, from the environment or a file of `SECRETS_DIR`. It reports on stdout in JSON lines and
logs warnings to stderr. It exits with `64` and a usage line for a wrong command line, and with `1` when something
failed.

```bash
npm run replay   -- [--tenant <tenantId>] [--batch-size <1-1000>] [--keep-old] [--allow-unreadable] [--status]
npm run backfill -- --file <events.ndjson> [--dry-run]
npm run parked   -- [--consumer <tenants|markets|trading>] [--retry]
```

- `replay` covers every registered tenant, or the one named. `--keep-old` keeps the rows of the old version.
  `--status` only prints the versions and their row counts. It exits with `2` when nothing failed but a tenant is held.
- `backfill` loads events from a file, see "State older than the streams".
- `parked` lists the parked messages, oldest first. With `--retry`, for after their cause is fixed, each goes through its
  consumer's handler again and is removed when that succeeds; it exits with `1` when some had to stay.

In a cluster a command runs inside the service's Pod, as a second Node process that shares the container's memory limit,
so cap its heap:

```bash
kubectl exec deploy/market-data -- node --max-old-space-size=96 dist/replay.js
kubectl exec deploy/market-data -- node dist/replay.js --status
kubectl exec deploy/market-data -- node --max-old-space-size=96 dist/parked.js
```

## After a restore

The position in the streams is kept by the broker, not by this database. So a database that was lost, or was put back
from a backup, gets only what comes next: the events between the backup and now do not come again by themselves. What to
do depends on what else went back:

- **Only `market_data` went back**, whole or for one tenant (`tenant.sh restore <tenant id> market_data`): once it is
  restored, delete the durable consumers as below. The service makes them again within a minute, also while it runs, and
  reads the streams from their oldest message, for all tenants; what it still has changes nothing.
- **`trading` or `markets` went back too**, or the whole server: leave the consumers alone. The streams still hold the
  trades and markets that the restore has undone, and reading them again would bring those back here.

When trading goes back, take `market_data` back with it, from the same dump: trading gives out the numbers of its trades
since then a second time.

This deletes the consumers, for the first case only:

```bash
kubectl exec -i -n prod deploy/market-data -- node --input-type=module - <<'EOF'
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
const connection = await connect({ servers: process.env.NATS_URL });
const manager = await jetstreamManager(connection);
for (const stream of ["TENANTS", "MARKETS", "TRADING"]) console.log(stream, await manager.consumers.delete(stream, "market-data"));
await connection.close();
EOF
```

Backups, the scripts that restore one and the same rule for every service are described in the repository
[`database`](https://github.com/RSO-ekipa10/database).

- **A tenant whose schema was gone**: its events were parked meanwhile. When only `market_data` was restored,
  `npm run parked -- --retry` takes them in and clears the list. When trading or markets went back too, do not retry
  those from before the restore: they are undone as well.
- **An empty database**: a tenant answers `503 tenant_not_ready` until its first event, and then lists only what came
  since. At start the service says so in one line of level error with `needsPerson: true`, when it holds no tenant and no
  processed event but messages were acknowledged earlier. It cannot tell an older database from a current one.
- **trading went back alone**: a trade whose number is taken by another one is kept in `consumed_events` but does not
  reach the prices, and `afterSequence` takes the other one for it; each is a line of level error with
  `needsPerson: true`.

What is older than the streams (30 days) comes only from the backup, or from a file (below).

## State older than the streams

The consumers read a stream from the oldest message it still holds, and `markets` and `trading` keep 30 days unless set
otherwise. What happened before that never arrives: such a market is not listed, and no rebuild can bring it back, since
the event was never logged. `backfill` loads such events from a file with one CloudEvent per line, in the same way as if
they had come from the stream:

```bash
npm run backfill -- --file events.ndjson --dry-run     # reads and counts, writes nothing
npm run backfill -- --file events.ndjson
kubectl exec -i deploy/market-data -- node --max-old-space-size=96 dist/backfill.js --file /dev/stdin < events.ndjson
```

The order of the lines does not matter, and loading a file twice changes nothing. Each change of a market's status has
to carry the version the market had then, so an export must not stamp them all with the present one. The check for that
sees one file only: keep the status changes of one market together. A line that cannot be read is reported and not stored.

## Configuration

Settings come from environment variables, and secrets from files (below). The service refuses to start with a message that names every invalid
setting, and never prints a value. `DATABASE_URL` holds a password, so in a cluster it is a file of the Secret
`market-data-env`, never part of the environment or of the chart's `env`. The settings marked **runtime** can also change while the service runs. The source of truth is [`src/config.ts`](src/config.ts) with `tests/config.test.ts`.

| Variable | Default | Meaning |
|---|---|---|
| `SECRETS_DIR` | none | The folder of the mounted Secret, one file per setting, the file's name the variable's. A file wins over the environment; the files are read once, at start |
| `APP_ENV` | `production` | Lowercase letters, digits and dashes. `local` is a run on a developer machine (no drain delay on shutdown); a deployment never uses it |
| `PORT` | `8080` | The HTTP port: the API and the health probes (1 to 65535) |
| `METRICS_PORT` | `9464` | Port of the listener that serves `GET /metrics`, 1 to 65535, never the same as `PORT` (see "Metrics") |
| `LOG_LEVEL` | `info` | **runtime.** `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | Drain delay after SIGTERM, 0 to 15000 (see "Shutdown") |
| `DATABASE_URL` | required (local: none) | PostgreSQL connection string with its login, `postgres://` or `postgresql://`. Only `APP_ENV=local` may leave it out, and the data then stays in memory |
| `DATABASE_POOL_MAX` | `5` (the chart sets `4`) | Most connections to the database, 1 to 50 |
| `NATS_URL` | required (local: none) | The NATS server with JetStream, `nats://` or `tls://`. Only `APP_ENV=local` may leave it out, and nothing is then consumed |

| `AUTH_JWKS_URL` | required (local: Keycloak on port 8081) | Where the identity provider publishes the keys that sign its tokens |
| `AUTH_ISSUER` | required (local: `http://localhost:8081/realms/chance`) | The `iss` a token must have |
| `AUTH_AUDIENCE` | required (local: `chance`) | The `aud` a token must have |
| `AUTH_ROLES_CLAIM` | `realm_access.roles` | Path to the realm roles inside a token |
| `AUTH_TENANT_CLAIM` | `organization` | Path to the organization claim |
| `HISTORY_MAX_POINTS` | `1000` | **runtime.** The most buckets one history request may span, 10 to 10000 |
| `HISTORY_ENABLED` | `true` | **runtime.** `false` pauses the price history |
| `GRAPHQL_INTROSPECTION` | `false` (`true` when `APP_ENV=local`) | Whether the GraphQL endpoint answers `__schema` and `__type` |
| `GRAPHQL_MAX_DEPTH` | `5` | The deepest query it runs, 1 to 10 |
| `GRAPHQL_MAX_COMPLEXITY` | `5000` | The costliest query it runs, 10 to 100000. It also bounds the rows one query holds in memory, so raise it only together with the memory limit |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP. Without it none are sent (see "Traces") |
| `SERVICE_VERSION` | `unknown` | The running version, named in the traces and in the metric `service_info`. The image sets it itself, from its build argument `VERSION` (the commit) |
| `RUNTIME_CONFIG_FILE` | none | The file with the runtime keys; the chart sets it |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | How often it is read again, 1000 to 3600000 |

At start the service runs the migrations before it listens, and tries 20 times, 3 seconds apart. `GET /health/ready`
answers `503` while the database does not respond, until the first attempt to take each consumer has ended (a broker
that is away ends it too), and while the broker refuses a consumer of a version that has not read yet, so that the release of such a version fails and is taken back. A read that meets a database that is away or too busy, as while
PostgreSQL restarts or ends a deadlock, answers `503 database_unavailable` with `Retry-After`, in GraphQL as an error with that code.
A statement gets 5 s: PostgreSQL ends it then, and when it says nothing at all the service gives up a second later and
closes the connection. The migrations of the start have no such limit; a single tenant's, at its first use or its
`TenantCreated`, gets 20 s a statement, the wait for another Pod's migrations included. A live event waits 22 s for a
replay, and the commands give a statement 10 minutes.

## Runtime configuration

`LOG_LEVEL`, `HISTORY_MAX_POINTS` and `HISTORY_ENABLED` change without a restart (ADR-037). The chart renders the block
`runtime` of its values into the ConfigMap `market-data-runtime`, mounts it as a directory and the service reads
`runtime.env` again every `RUNTIME_CONFIG_POLL_MS`. A variable set in the environment wins over the file. A deleted line
goes back to the value the service started with; an empty or invalid one keeps the value in force, so a typo never
undoes a pause, and is logged.

### Changing a runtime key in the cluster

Argo CD runs the chart, so a key changes in Git: a pull request in the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments) sets it under `settings` of the service in `apps/values.yaml`, for
example `"runtime.HISTORY_ENABLED": "false"`. The quotes stay, because the chart takes text only. A change made by hand
in the cluster is undone.

## Metrics

`GET /metrics` answers in the Prometheus text format on `METRICS_PORT` (9464), a listener of its own that answers 404 to
every other path. The API port never serves it, so the gateway has nothing to route there.
[`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) is the same module in every Node service of the
platform (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets | `method`, `route`, `status_code` |
| `market_data_projection_events_total` | counter | `result`: `applied`, `unchanged`, `not_projected` or `duplicate` |
| `market_data_projection_trade_sequence_gap` | histogram | none |
| `graphql_errors_total` | counter | `code` |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `db_pool_connections` | gauge | `state`: `total` (all the pool holds, at most `DATABASE_POOL_MAX`) or `idle` |
| `db_pool_waiting_clients` | gauge | none |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- `route` is the route's template (`/v1/market-data/markets/:marketId`), or `unmatched` when no route matched, so an id or
  a raw URL never becomes a label value. A URL that Fastify cannot route (400 for a broken percent-encoding, 414 for a
  parameter over 512 characters) is answered before any hook and counts as `unmatched` too.
- `tenant` is the organization of the token the service verified, or `none`: no token, a rejected one or one without an
  organization. It is never read from a header or the body.
- `status_code` is `499` for a request whose connection closed before its answer was complete: a closed browser, or the
  gateway that gave up. Its duration ends there, so the slowest requests are in the histogram too.
- The duration histogram has no `tenant` label. A histogram is 14 series for each combination of labels, and anybody can
  create a tenant.
- `result` says what became of a consumed market or trade event, counted after its transaction: it changed the read
  model, it was kept but added nothing, it was kept for a later version to read, or it had been received before.
- The sequence gap is observed for each trade that changes the read model: the trades of its market that are still
  missing below the highest sequence seen. 0 means none, more means a trade overtook an earlier one.
- `code` is that of an entry in the `errors` of a GraphQL answer, so an answer with two errors counts twice. Every code
  is there at 0 from the start, so an alert sees the first `internal_error`; any other would count as `unknown`. No tenant or market id is a label of these
  three series.
- The two pool series are read at every scrape and exist only with a database.

In the chart the port is `metrics.port`: it becomes `METRICS_PORT`, the container port `metrics` and the Pod annotations
`prometheus.io/scrape`, `prometheus.io/port` and `prometheus.io/path`. The Service does not expose it, and rendering
fails when it equals `service.port`.

## Traces

A trace shows one request on its way through the services and where its time went. The service takes part with
OpenTelemetry (ADR-072), so one order can be followed from trading into the read model; the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is the module of the other
Node services with two changes: a message without a trace starts one (`consumed.ts`), and a statement is named without
the tenant's schema (`database.ts`).

| Span | Made for | Attributes besides the status |
|---|---|---|
| `GET /v1/market-data/markets/:marketId` | each request, from its arrival to the end of its answer; `GET` alone when no route was found | `http.request.method`, `http.route`, `http.response.status_code`, `tenant.id` (of the checked token) |
| `process si.chance.trading.TradeExecuted.v1` | each delivery of an event, from the broker's hands to the acknowledgement; `process` alone for a message that is no event | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `SELECT market_summaries`, `SELECT set_config`, `COMMIT` | each statement: what it does and to which table, or which function it calls; the read of a price history starts from `unnest`, so it is `SELECT unnest` | `db.system.name`, `db.operation.name`, `db.collection.name` |
| `pool.connect` | the wait for a connection of the pool; long ones mean that the pool is the bottleneck | `db.system.name` |
| `inbox-purge` | each purge of the inbox, a trace of its own | none |
| `GET identity` | each fetch of the signing keys | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |

- **The caller's trace goes on** when the request has a `traceparent` (W3C). Without one, with two or with one that cannot
  be read, the request starts a trace of its own.
- **Events.** The publishers send the `traceparent` of the request that wrote the event as a header of the message, never in
  the event, and the span hangs on the one that published it: the time between the two is the time the event waited. An
  event given back to the broker has a failed span for each try, a message that is parked or skipped a failed one with
  `not_an_event`. A message whose header is missing, repeated or not readable is handled like any other, in a trace of
  its own.
- **GraphQL.** Every query is a span `POST /v1/market-data/graphql`: neither its text nor its variables nor its operation
  name is in it, since the caller writes all three. A query with a failed field answers 200, so its span has not failed;
  `graphql_errors_total` counts those.
- **A paused history** (`HISTORY_ENABLED`) is a 503 for the caller but no failed span.
- **From the log to the trace.** Every line written inside a trace has `trace_id` and `span_id`.
- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the work. Without
  it nothing is sent and the SDK is not loaded; the log lines still name the trace a request or an event came with.
- **All are kept**, unless the `traceparent` says that its trace is not (the sampled flag).
- **A store that is slow or gone** costs neither a request nor an event anything: at most 2048 spans wait, a batch is given up after 5 s and the
  shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over.
- **What is left out.** No span has a statement or its values, a URL with its ids and filters, a header, a token, a user id or anything of an
  event's data, share links included. A failed span has the
  code or the class of the error (`error.type`), never its message.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. The NetworkPolicy then also opens the way out to the namespace
  `networkPolicy.egress.tempo.namespaceLabels` (`monitoring`) on the port `networkPolicy.egress.tempo.port` (4318);
  rendering fails when that is not the port of the address, since the traces would vanish without a word.
- **No span** for the probes, for `/metrics`, for the wait for the next event, for the
  migrations of the start and the looks through all schemas after it, and for the [commands](#commands). A schema brought
  up to date at a tenant's first use is in the trace of that request or event.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service shuts down in two parts, so that a rolling deploy does not fail requests
that were already on their way:

1. **Drain.** `GET /health/ready` answers `503` from this moment. The service keeps serving requests for
   `SHUTDOWN_DELAY_MS` (default 5 seconds), the time the load balancer needs to take the Pod out of rotation.
2. **Close.** The HTTP server stops accepting requests and finishes the ones in flight, the metrics listener closes, the consumers finish the message
   in hand, the last traces are sent (for 2 seconds at most), then the process exits with `0`. If closing takes more than 10 seconds after the delay, it exits with `1`.

The delay is limited to 15 seconds, so delay plus close always ends inside the 30 seconds Kubernetes allows before it
sends SIGKILL.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start
curl -i http://localhost:8080/health/live
```

Without `DATABASE_URL` the data stays in memory, and a tenant is registered when it is first asked for. Without
`NATS_URL` nothing is consumed. The commands above need a database, so not this mode.

The API checks tokens even locally: by default against a Keycloak of the identity repository on port 8081.
[`compose.yaml`](compose.yaml) starts PostgreSQL and NATS, and its header says how to run the service with them.

A local run answers introspection, so a GraphQL client can read the schema from
`http://localhost:8080/v1/market-data/graphql`:

```bash
curl -X POST http://localhost:8080/v1/market-data/graphql -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"query": "{ markets { items { question currentPriceYesMicro } } }"}'
```

A local run without `NATS_URL` also has `POST /local/events`, which takes one CloudEvent and handles it as the consumer
of its stream would, so the API has something to show:

```bash
curl -X POST http://localhost:8080/local/events -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{
  "specversion": "1.0", "id": "018f3c1e-7a00-7000-8000-000000000001", "type": "si.chance.markets.MarketOpened.v1",
  "tenantid": "'"$TENANT_ID"'",
  "data": { "marketId": "018f3c1e-7a00-7000-8000-000000000101", "version": 1, "question": "Will it rain?",
            "startingPrice": 0.4, "openedAt": "2026-11-01T10:00:00Z", "closeTime": "2026-11-03T10:00:00Z" }
}'
```

## Tests

```bash
npm run lint                     # ESLint, including the layer rules below
npm run typecheck
npm test                         # unit and web tests; npm test -- --coverage for the coverage report (80 % threshold)
npm run test:integration         # the PostgreSQL store and the JetStream consumer on real servers; needs Docker
```

The integration tests also run two consumers on one durable and check that each message reaches exactly one of them.

The chart is checked the way the pipeline checks it: `helm lint helm -f helm/values-dev.yaml` (and the prod values), and
`helm template market-data helm -f helm/values-prod.yaml` through `kubeconform -strict`.
The prod values render the NetworkPolicy too. `tests/chart.test.ts` also renders it with and without the address of the
traces where `helm` is installed.

## Layout

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | How consumed events are read, the projection rules, history candles, units, tenant schema names | nothing |
| `src/usecases` | The ports, giving a new tenant its schema, recording and projecting a consumed event, rebuilding the read model, the market, list and history reads | the domain |
| `src/adapters` | The PostgreSQL store and migrator, the in-memory store, the JetStream consumer and its message handlers, the runtime-file watcher, the inbox purge, the metrics, the traces, the clock | the domain, the use cases and their ports |
| `migrations` | The SQL of the shared schema and of a tenant schema | |
| `contracts` | The HTTP API (OpenAPI), the GraphQL schema, the consumed events (AsyncAPI) and copies of the publishers' contracts | |
| `src/web` | The Fastify app, token checks, routes (the local events route among them) and their schemas, problem details; in `graphql`, the GraphQL endpoint with its resolvers, errors and limits | the domain, the use cases |
| `src/main.ts` | Composition root: configuration, logger, store, consumers, web application, shutdown | everything |
| `src/replay.ts`, `src/replay-run.ts`, `src/backfill.ts`, `src/backfill-run.ts`, `src/parked.ts`, `src/parked-run.ts`, `src/command-line.ts`, `src/command-store.ts` | The commands: entries, loops (tested without a database), arguments and exit codes, the database connection | everything |
| `src/config.ts`, `src/secret-files.ts`, `src/shutdown.ts` | Typed configuration, the secret files and the shutdown sequence (its steps are passed in, so it is tested with fake timers) | the logger port |
| `helm` | Chart with dev and prod values, the runtime ConfigMap and a `helm test` smoke test | |

Imports point inward (ADR-001): the lint fails when an inner layer imports an outer one.

`graphql` is pinned to one version: it refuses to mix copies of itself, so mercurius and this code have to load the same
one (`vitest.config.ts` says so to the tests).

## Scaling

In prod a HorizontalPodAutoscaler runs market-data on one or two Pods by CPU use (`autoscaling` in `helm/values-prod.yaml`,
ADR-063):

```
desired replicas = ceil(current replicas x current CPU / target CPU), at least 1 and at most 2
```

The target is 120 % of the CPU request. The request is 25m, so that is 30m for each Pod on average: one Pod that uses
45m is at 180 %, and ceil(1 x 180 / 120) = 2. Kubernetes ignores a difference of up to 10 %, so the second Pod comes above
about 33m; it goes again once the two have stayed at 15m or less on average for 5 minutes. The scheduler prefers
different machines for the two (`topologySpreadConstraints`); on a single machine both still start.

**Tried on AKS, 2026-12-27.** 25 reads a second for three minutes took one Pod to 208 % of its request. The autoscaler asked for
the second Pod 100 s after the start, because the CPU figures come late, and it was ready 3 s later. All 4,441 requests were answered
with `200`, 95 % of them within 44 ms.

- **Why this service.** It is the read side and keeps no state of its own in a Pod (ADR-058). The Pods compete on one
  durable consumer for each of the three streams (`tests/integration/nats.integration.test.ts`). Two Pods may purge the
  inbox at once, and the schema recheck and a `replay` run under PostgreSQL locks.
- **What it needs.** The cluster's metrics server, and a CPU request on the container.
- **Rollouts.** One Pod at a time and never a third one that serves (`maxSurge: 0`), to stay within the database role's 10
  connections. A Pod that is stopping keeps its own for some seconds; a new one that is refused meanwhile tries again.
  With one Pod a deploy therefore leaves a gap of a few seconds on the read side. A new Pod that does not get ready makes
  the gap last until the release is taken back.
- **Connections.** Two busy Pods hold at most 8 of the 10, so that one stays free: a role at its limit is turned away
  on every database. A command opens up to 2 more.
- **Limits.** The node is small: a second Pod may wait until the cluster has a second node (ADR-063).

To watch it: `kubectl get hpa market-data -n prod --watch`.

## Delivery

Pull requests run lint, type check, tests with coverage, chart checks and an image build. A merge to `main` builds the
image once, pushes it to Docker Hub and releases the version: the pipeline writes the commit and the image digest into
the repository [`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings it into the namespace `prod` and runs
the smoke test of the chart. A version that fails is taken back. To go back by hand, revert the release commit there, or
run the pipeline here with the older commit; neither undoes a migration. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). A second workflow,
[`integration.yml`](.github/workflows/integration.yml), runs the tests against a real PostgreSQL on every pull request
and on `main`.

The image holds `dist/`, the migrations, `contracts/graphql` (the schema is read at start) and the production dependencies, exposes port 8080 and runs as a non-root user on a read-only
file system.

The chart (`helm`) creates a Deployment, in prod its HorizontalPodAutoscaler, a Service with the one port `http` 8080 (the Pod has the port `metrics` too), the ConfigMaps with the environment and
the runtime file, and a `helm test` smoke test that asks the readiness endpoint through the Service. With `networkPolicy.enabled`, as in production, it also creates a
NetworkPolicy: the port then admits only the API gateway and that smoke test, and the metrics port admits only the
namespace `networkPolicy.metrics.namespace` (`monitoring`), and the Pods reach only PostgreSQL, NATS,
the identity provider, DNS and, when `tracing.endpoint` is set, the store of the traces. The release carries `image.digest`, so a
Pod runs exactly the image that was built. The schema of the chart bounds `SHUTDOWN_DELAY_MS`, so a bad value fails
`helm lint` and not the rollout.

The chart expects the Secret `market-data-env` with `DATABASE_URL`; `deployments` creates it from the organization
secret `MARKET_DATA_ENV`. The chart mounts it read-only at `/run/secrets/app` and sets `SECRETS_DIR` to that folder, so
the password is not in the process environment, where child processes, `kubectl describe` or a dump would show it. The
files are read at start only; after a change of the Secret the Pod has to restart. A runtime key placed in the Secret is
only the value at start: where the runtime file sets it too, the file wins. To see which keys a Pod has (names
only, never the content): `kubectl exec -n prod deploy/market-data -- ls /run/secrets/app`.

`AUTH_ISSUER` is empty in `helm/values-prod.yaml`. The shared pipeline sets it to `https://<public host>/realms/chance`
from the organization variable `PUBLIC_HOST`, for the production chart checks and for a release, and a release without
the variable stops. A pull request that gets no organization variables, as from Dependabot or a fork, checks the chart with a
stand-in host.

## Follow-ups

- **What it needs to run.** PostgreSQL with the database and the login role `market_data`, which owns it, and the
  organization secret `MARKET_DATA_ENV`; NATS with JetStream; tenants, markets and trading, which publish the streams; the identity
  provider, and a gateway that forwards `/v1/market-data`.
- **Backfill exports.** Needed only when this service goes live later than the streams keep their messages: the
  publishers would have to export their past events (see "State older than the streams").
- **GraphQL.** Queries only: no mutations or subscriptions (the read model changes by events), no persisted queries and
  no batching.
- **Clients.** The web app reads the prices, their history and the market overview here. Its tokens have to carry the
  organization and its groups.
- **NetworkPolicy.** The cluster enforces it, so the labels in `networkPolicy` have to match the gateway's Pods and the
  shared PostgreSQL, NATS and identity Pods: check them when one of those is renamed.
