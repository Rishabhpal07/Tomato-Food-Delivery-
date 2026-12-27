# Tomato Food Delivery Backend

Tomato is a TypeScript modular monolith for a food-delivery assignment. The API
server and BullMQ worker are separate processes; `npm start` supervises both
for single-service deployments, while they can also be run independently.
PostgreSQL is the source of truth for orders and assignment; Redis is used for
rider geolocation, pub/sub, and BullMQ.

## Requirements

- Node.js 22+
- npm
- A Neon PostgreSQL database
- Redis 7+
- Docker Compose (optional)

The Prisma 7 setup uses `@prisma/adapter-neon` and the existing
`prisma.config.ts`. Configure both Neon connection strings; use the pooled URL
for the application and the direct/unpooled URL for Prisma migrations.

## Local setup

```sh
npm ci
cp .env.example .env
```

Edit `.env` and set `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, `JWT_SECRET` (at
least 32 characters), `PAYMENT_WEBHOOK_SECRET`, and `REDIS_URL`. Keep real
credentials out of source control. Start Redis locally or use the Compose Redis
service below.

Apply migrations and compile the project:

```sh
npx prisma migrate deploy
npx prisma generate
npm run build
```

Run the API and worker in separate terminals:

```sh
npm run dev
npm run dev:worker
```

The API listens on `PORT` (default `3000`). The worker consumes dispatch jobs
and publishes transactional outbox events. Do not run dispatch inside the API
request process.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATABASE_URL` | Neon pooled application connection | required |
| `DATABASE_URL_UNPOOLED` | Direct connection for Prisma CLI/migrations | required by Prisma CLI |
| `JWT_SECRET` | HS256 access-token signing key, minimum 32 chars | required |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 webhook verification key | required |
| `PAYMENT_WEBHOOK_TOLERANCE_SECONDS` | Maximum webhook timestamp age | `300` |
| `REDIS_URL` | Redis connection used by API and worker | `redis://localhost:6379` |
| `DISPATCH_SEARCH_RADIUS_KM` | Rider search radius | `5` |
| `ETA_ESTIMATED_SPEED_KMH` | Straight-line ETA speed estimate | `25` |
| `SUPPORT_LLM_BASE_URL` | Optional OpenAI-compatible support provider URL | unset; deterministic fallback |
| `SUPPORT_LLM_MODEL` | Support response model | `qwen2.5:3b` |
| `SUPPORT_LLM_API_KEY` | Optional provider key | empty |
| `ENABLE_EVAL_ENDPOINT` | Mount the evaluation actor endpoint only when `true` | `false` |
| `SIMULATION_RUN_ID` | UUID that scopes a simulation API/worker/simulator run | unset |
| `NODE_ENV` | Runtime environment | `development` |
| `PORT` | API port | `3000` |

The test assignment webhook secret is `whsec_aiopen_r2_test`; set it through
`PAYMENT_WEBHOOK_SECRET` in the local environment when running those
assignment-compatible tests. On the submission deployment, explicitly set
`ENABLE_EVAL_ENDPOINT=true`; the repository default remains disabled.

When no support model URL is configured, or the configured provider is
unavailable or returns an invalid response, support uses a deterministic
neutral-tone response composed exclusively from the authorized order,
timeline, payment, rider-location, and ETA database/service records. The model
only selects tone and is never used as the source of order facts.

## Architecture and behavior

- `src/auth`, `src/orders`, `src/payments`, `src/riders`, `src/dispatch`,
  `src/tracking`, and `src/support` contain feature-specific schemas/services.
- `src/controllers` and `src/routes` adapt those features to Express.
- `src/worker.ts` runs BullMQ dispatch and the outbox publisher independently
  from `src/index.ts`.
- Order status changes are validated against the state machine. An order can
  only be accepted after a successful payment webhook.
- `Idempotency-Key` is scoped to the authenticated customer for order creation.
- Rider locations are kept in Redis GEO with a 60-second last-seen TTL. Stale
  riders are filtered out even if a GEO member remains.
- Dispatch offers expire after 30 seconds. PostgreSQL transactions, row locks,
  conditional updates, and unique constraints protect assignment. Rider
  capacity is derived from active assigned orders and live offer reservations.
- `READY` order transitions write a transactional outbox event; the worker
  enqueues dispatch asynchronously.
- Simulation mode requires a UUID `SIMULATION_RUN_ID` and Redis DB 1. It uses a
  run-specific queue and only publishes/dispatches events tagged for that run;
  normal processes keep the existing queue and Redis DB 0.
- Tracking uses authenticated SSE. See [docs/order-tracking-sse.md](./docs/order-tracking-sse.md).
- Support tools read actual order/timeline/location data before composing a
  response. Model-generated text is not treated as a source of order facts.

## API and testing

OpenAPI JSON is available at `/openapi.json`; interactive Swagger UI is at
`/docs`. `/healthz` is a liveness check and `/readyz` checks PostgreSQL and
Redis dependencies.

| Endpoint | Access | Description |
| --- | --- | --- |
| `POST /api/auth/register` | Public | Register customer |
| `POST /api/auth/login` | Public | Get a JWT |
| `POST /api/orders` | Customer | Create order; requires `Idempotency-Key` |
| `POST /api/orders/:id/status` | Restaurant/rider/admin as allowed by transition | Update order state |
| `GET /api/orders/:id` | Order owner, restaurant, assigned rider, or admin | Read order |
| `POST /api/riders/:id/location` | Owning rider or admin | Update location |
| `GET /api/riders/:id/offers` | Owning rider | List unexpired offers |
| `POST /api/riders/:id/offers/:offerId/accept` | Owning rider | Accept a dispatch offer |
| `POST /api/riders/:id/offers/:offerId/reject` | Owning rider | Reject a dispatch offer |
| `GET /api/orders/:id/track` | Order owner, restaurant, or admin | SSE order tracking |
| `POST /api/payments/webhook` | Signed provider request | Process mock payment webhook |
| `POST /api/support/ask` | Authenticated customer | Ask grounded order support question |
| `POST /api/eval/actors` | Public only when enabled | Create evaluation actors |

Webhook signatures use `X-Signature: t=<unix-seconds>,v1=<hex>` where the
signature is HMAC-SHA256 over `<t>.<exact-raw-request-body>`.
The offers endpoint uses the assignment contract
`{ "offers": [{ "offer_id": 1, "order_id": 1 }] }`.
Processed webhook event IDs are rejected with HTTP 409 if delivered again.

Run the test suite and type-check:

```sh
npm test
npm run build
```

## Deployment

Provide the same `DATABASE_URL`, `REDIS_URL`, JWT secret, payment webhook
secret, and required feature flags to the API and worker. In the submission
environment enable the evaluation endpoint with `ENABLE_EVAL_ENDPOINT=true`.
Use a managed Redis service reachable from both processes; do not use
`localhost` for a remote deployment.

For one Render Web Service, build the project and use `npm start`. The
orchestrator starts `node dist/index.js` and `node dist/worker.js` as child
processes, forwards SIGTERM/SIGINT for graceful shutdown, and stops the sibling
with a non-zero exit if either child exits unexpectedly. Use this mode instead
of starting a separate worker service for the same queue.

```sh
npm ci
npx prisma generate
npx prisma migrate deploy
npm run build
npm start
```

For deployments that intentionally use separate services, start the API
directly and run the worker separately. Do not combine `npm start` with another
worker service against the same queue:

```sh
npm ci
npx prisma generate
npm run build
node dist/index.js
```

```sh
npm ci
npx prisma generate
npm run build
npm run worker
```

`prisma migrate deploy` applies checked-in migrations; do not use `migrate reset`
against a submission database. The Docker build generates Prisma Client and
copies the complete `dist` directory; its default command uses `npm start` to
run both processes. Docker Compose overrides the API container command to run
only `node dist/index.js` and starts one worker container with `npm run worker`.
The API health check is `/readyz`; `/healthz` remains a liveness-only check.
Swagger UI is served at `/docs`.

## Evaluation endpoint

Set `ENABLE_EVAL_ENDPOINT=true` to mount `POST /api/eval/actors`; otherwise it
returns the normal not-found response. It accepts this exact shape:

```json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 3,
  "near": { "lat": 19.076, "lng": 72.8777 },
  "rider_capacity": 1
}
```

It creates matching user/profile records, JWTs, and initial available rider
locations in Redis. The response arrays contain profile `id` values and bearer
`token` values; rider entries also return the requested `capacity`. Actors
created by this endpoint are persisted; use a disposable assignment database.
Dispatch capacity is derived from active assigned orders in PostgreSQL, while
unexpired offers reserve capacity under a rider row lock; no assignment counter
is maintained. A rider may have up to the configured `rider_capacity` active
orders.

## Dispatch simulator and cleanup

The simulator creates 100 riders, 20 restaurants, customers, and menu items,
then creates orders through the API, signs payment webhooks, advances each order
to `READY`, moves riders every five seconds, and accepts/delivers offers through
the rider API. All run-owned records are tagged directly or traceable through
their tagged user/order. It queries only the run's orders for dispatch
invariants.

Use one freshly generated UUID for the entire run. Replace the example UUID
below with that same value in every terminal. The API and worker share the
existing Neon `DATABASE_URL`; only the simulation processes use Redis DB 1.
Normal application processes retain Redis DB 0. Start the API and worker in
separate terminals with:

```sh
RUN_ID=4ec44c88-0556-455d-b710-8f04b937228b
SIMULATION_RUN_ID="$RUN_ID" REDIS_URL=redis://localhost:6379/1 ENABLE_EVAL_ENDPOINT=true PORT=3001 npm run dev
```

```sh
RUN_ID=4ec44c88-0556-455d-b710-8f04b937228b
SIMULATION_RUN_ID="$RUN_ID" REDIS_URL=redis://localhost:6379/1 npm run dev:worker
```

Run the benchmark against that API:

```sh
RUN_ID=4ec44c88-0556-455d-b710-8f04b937228b
SIMULATION_RUN_ID="$RUN_ID" REDIS_URL=redis://localhost:6379/1 ENABLE_EVAL_ENDPOINT=true SIMULATOR_API_URL=http://127.0.0.1:3001 npm run simulate -- --orders=300 --duration-seconds=120
```

The simulator requires the API, worker, Redis, and Neon migrations to be ready.
`--drain-seconds` controls the post-generation drain period (default `180`).
Nothing is cleaned up automatically. After stopping the simulation API and
worker, preview the exact run's cleanup, then explicitly apply it:

```sh
RUN_ID=4ec44c88-0556-455d-b710-8f04b937228b
SIMULATION_RUN_ID="$RUN_ID" REDIS_URL=redis://localhost:6379/1 npm run cleanup:simulation -- --run-id="$RUN_ID"
SIMULATION_RUN_ID="$RUN_ID" REDIS_URL=redis://localhost:6379/1 npm run cleanup:simulation -- --run-id="$RUN_ID" --apply --processes-stopped
```

Replace the sample UUID with a fresh value for each benchmark and use it
consistently. The first cleanup command is read-only. Run the `--apply` command
only after reviewing its plan and stopping the simulation API and worker.

Cleanup refuses to proceed if tagged actors/menu items are referenced by
non-simulation orders. It deletes only rows tagged with the run UUID or linked
through that run's users/orders, removes only that run's BullMQ queue and rider
GEO members, and never flushes Redis. Existing rows remain untagged and are not
eligible for cleanup.

## Docker Compose

Compose starts API, worker, and Redis. PostgreSQL remains an external Neon
database because the application is configured with Prisma's Neon adapter;
the compose file intentionally does not substitute a local PostgreSQL server.

Create and fill `.env` first, then run:

```sh
docker compose up --build
```

The containers override `REDIS_URL` to use the Compose Redis service. API port
is configurable with `PORT`; readiness probes require both Neon and Redis to be
available. Apply migrations from the project environment before deploying:

```sh
npx prisma migrate deploy
```

Use an appropriately protected production secrets store rather than a committed
`.env` file. Restrict access to the evaluation endpoint and mock payment
provider in production deployments.
