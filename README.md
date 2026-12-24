# market-data

The read side of **Chance**, meant to serve market lists and price history per tenant.

So far the repository holds the service skeleton (typed configuration, JSON logs, graceful shutdown, problem details of
RFC 9457, the health probes, an image and a chart) and the rules that turn the events of the other services into market
data. Nothing reads the events yet, and no market data is served.

## Units

As in the other services (ADR-055), every quantity is an exact integer in micro-units and its JSON field ends in
`Micro`. A price is **microcredits per share of YES**, `10000` (0.01) to `990000` (0.99); the NO price is always
`1000000` minus it. A volume is microcredits traded (1 credit = 1 000 000). Sums are checked, never floating point. A
trade's price is accepted as trading's contract publishes it (any integer of the range); a market's starting price,
which markets sends as a decimal with two places, is converted exactly.

An event that PostgreSQL could not store (a NUL character or half a surrogate pair anywhere in it, or nesting beyond 32
levels) is not kept for its tenant. A time whose year in UTC is outside 0000 to 9999 makes an event unreadable.

## Configuration

Settings come from environment variables. The service refuses to start with a message that names every invalid
setting, and never prints a value. The source of truth is [`src/config.ts`](src/config.ts) with `tests/config.test.ts`.

| Variable | Default | Meaning |
|---|---|---|
| `APP_ENV` | `production` | Lowercase letters, digits and dashes. `local` is a run on a developer machine (no drain delay on shutdown); a deployment never uses it |
| `PORT` | `8080` | The HTTP port: the API and the health probes (1 to 65535) |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | Drain delay after SIGTERM, 0 to 15000 (see "Shutdown") |

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service shuts down in two parts, so that a rolling deploy does not fail requests
that were already on their way:

1. **Drain.** `GET /health/ready` answers `503` from this moment. The service keeps serving requests for
   `SHUTDOWN_DELAY_MS` (default 5 seconds), the time the load balancer needs to take the Pod out of rotation.
2. **Close.** The HTTP server stops accepting requests and finishes the ones in flight, then the process exits with `0`.
   If closing takes more than 10 seconds after the delay, it exits with `1`.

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

## Tests

```bash
npm run lint                     # ESLint, including the layer rules below
npm run typecheck
npm test                         # unit and web tests; npm test -- --coverage for the coverage report (80 % threshold)
```

The chart is checked the way the pipeline checks it: `helm lint helm -f helm/values-dev.yaml` (and the prod values), and
`helm template market-data helm -f helm/values-prod.yaml` through `kubeconform -strict`.

## Layout

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | How consumed events are read, the projection rules, history candles, units, tenant schema names | nothing |
| `contracts` | The consumed events (AsyncAPI) and copies of the publishers' contracts | |
| `src/web` | The Fastify app, the health routes, problem details | nothing else of the service |
| `src/main.ts` | Composition root: configuration, logger, web application, shutdown | everything |
| `src/config.ts`, `src/shutdown.ts` | Typed configuration and the shutdown sequence (its steps are passed in, so it is tested with fake timers) | the logger port |
| `helm` | Chart with dev and prod values and a `helm test` smoke test | |

Imports point inward (ADR-001): the lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage, chart checks and an image build. A merge to `main` builds the
image once and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml).

The image holds `dist/` and the production dependencies, exposes port 8080 and runs as a non-root user on a read-only
file system.

The chart (`helm`) creates a Deployment, a Service with the one port `http` 8080, the environment ConfigMap and a
`helm test` smoke test that asks the readiness endpoint through the Service. The pipeline passes `image.digest`, so a
Pod runs exactly the image that was built. The schema of the chart bounds `SHUTDOWN_DELAY_MS`, so a bad value fails
`helm lint` and not the rollout.
