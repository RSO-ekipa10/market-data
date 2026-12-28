import pg from "pg";
import { isUuid } from "../../domain/envelope.js";
import { bucketWidthMs } from "../../domain/history.js";
import type { MarketStatus, MarketSummary } from "../../domain/projection.js";
import { buildStartFor } from "../../domain/rebuild.js";
import { parkedReason } from "../../domain/storable.js";
import { tenantSchemaName } from "../../domain/tenant.js";
import type { Outcome } from "../../domain/units.js";
import type { Inbox, ParkingLot } from "../../usecases/ports/delivery.js";
import type { EventLog } from "../../usecases/ports/event-log.js";
import type { MarketQueries, PriceSlice, ProjectionWriter, VersionUpkeep } from "../../usecases/ports/read-model.js";
import type { Logger } from "../../usecases/ports/runtime.js";
import type { ServiceData, Store, TenantData, TenantDirectory, TenantStore } from "../../usecases/ports/store.js";
import type { VersionRecord, VersionRegistry } from "../../usecases/ports/versions.js";
import { TenantNotReady, TenantSchemaMissing } from "../../usecases/errors.js";
import { withClient } from "./connection.js";
import { connectionSilent } from "./unavailable.js";
import { MIGRATIONS_DIRS, isLockTimeout, provisionTenantSchema, tenantState, upgradeTenantSchema } from "./migrate.js";
import type { MigrationFolders } from "./migrate.js";
import { MissingSchemas } from "./missing-schemas.js";

/** A pool, or a connection that belongs to one open transaction. */
type Db = Pick<pg.Pool, "query">;

/** What the ports run on. */
type Ground = { db: Db; inTransaction: boolean };

/** First key of a tenant's projection lock, the second being a hash of its schema name. */
const PROJECTION_LOCK_CLASS = 747;
/** A live writer's wait while a replay compares two versions. Under the 30 s after which the broker delivers again. */
const WRITER_LOCK_WAIT_MS = 22_000;
/** Old inbox entries go in batches, so that no statement over a long backlog runs into the pool's limit. */
const INBOX_PURGE_BATCH = 5000;

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const affected = (result: pg.QueryResult): number => result.rowCount ?? 0;

/** pg returns bigint and numeric as text. */
function exact(value: string | number): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${value} is not an exact integer`);
  return number;
}

function needTransaction({ inTransaction }: Ground): void {
  if (!inTransaction) throw new Error("This runs inside a transaction only");
}

// Shared tables are always named with the prefix "shared."; a tenant's tables with the schema name that
// tenantSchemaName makes from a validated tenant id. Request and event text only ever travels as parameters.

// ---------------------------------------------------------------------------------------------------------------
// Shared tables

function inboxOver(db: Db): Inbox {
  return {
    async wasProcessed(consumer, eventId) {
      const found = await db.query("SELECT 1 FROM shared.inbox WHERE consumer = $1 AND event_id = $2", [consumer, eventId]);
      return affected(found) === 1;
    },
    async markProcessed(entry) {
      const written = await db.query(
        "INSERT INTO shared.inbox (consumer, event_id, event_type, processed_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [entry.consumer, entry.eventId, entry.eventType, entry.processedAt],
      );
      return affected(written) === 1;
    },
    async isEmpty() {
      return affected(await db.query("SELECT 1 FROM shared.inbox LIMIT 1")) === 0;
    },
    async forgetBefore(time) {
      let total = 0;
      for (;;) {
        const deleted = affected(
          await db.query("DELETE FROM shared.inbox WHERE ctid = ANY (ARRAY(SELECT ctid FROM shared.inbox WHERE processed_at < $1 LIMIT $2))", [time, INBOX_PURGE_BATCH]),
        );
        total += deleted;
        if (deleted < INBOX_PURGE_BATCH) return total;
      }
    },
  };
}

function directoryOver(ground: Ground, logger: Logger, folders: MigrationFolders): TenantDirectory {
  const { db } = ground;
  return {
    async provision(tenantId, now) {
      // Its lock and the new schema belong to the transaction.
      needTransaction(ground);
      await provisionTenantSchema(db, tenantId, now, logger, folders);
    },
    async listIds() {
      const found = await db.query<{ tenant_id: string }>("SELECT tenant_id FROM shared.tenant_registry ORDER BY tenant_id");
      return found.rows.map((row) => row.tenant_id);
    },
  };
}

type ParkedColumns = {
  consumer: string; stream_sequence: string; subject: string; payload: Buffer; reason: string; deliveries: number; parked_at: Date;
};

function parkingOver(db: Db): ParkingLot {
  return {
    async park(message) {
      // The update matches the same payload only, so another message under the key writes nothing.
      const written = await db.query(
        `INSERT INTO shared.parked_events AS parked (consumer, stream_sequence, subject, payload, reason, deliveries, parked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (consumer, stream_sequence)
         DO UPDATE SET reason = EXCLUDED.reason, deliveries = EXCLUDED.deliveries, parked_at = EXCLUDED.parked_at
          WHERE parked.payload = EXCLUDED.payload`,
        [
          message.consumer, message.streamSequence, message.subject, Buffer.from(message.payload),
          parkedReason(message.reason), message.deliveries, message.parkedAt,
        ],
      );
      if (affected(written) === 0) throw new Error(`Another message is parked as ${message.consumer}/${message.streamSequence}`);
    },
    async list(consumer, limit, after) {
      const found = await db.query<ParkedColumns>(
        `SELECT * FROM shared.parked_events
          WHERE ($1::text IS NULL OR consumer = $1)
            AND ($3::timestamptz IS NULL OR (parked_at, consumer COLLATE "C", stream_sequence) > ($3, $4::text, $5::bigint))
          ORDER BY parked_at, consumer COLLATE "C", stream_sequence LIMIT $2`,
        [consumer, limit, after?.parkedAt ?? null, after?.consumer ?? null, after?.streamSequence ?? null],
      );
      return found.rows.map((row) => ({
        consumer: row.consumer, streamSequence: exact(row.stream_sequence), subject: row.subject, payload: row.payload,
        reason: row.reason, deliveries: row.deliveries, parkedAt: row.parked_at,
      }));
    },
    async remove(consumer, streamSequence) {
      await db.query("DELETE FROM shared.parked_events WHERE consumer = $1 AND stream_sequence = $2", [consumer, streamSequence]);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Stored events

type EventColumns = {
  position: string; event_id: string; event_type: string; market_id: string | null; event: Record<string, unknown>; received_at: Date;
};

function eventLogOver(db: Db, schema: string): EventLog {
  const table = `${schema}.consumed_events`;
  return {
    async append(event) {
      const written = await db.query(
        `INSERT INTO ${table} (event_id, event_type, market_id, event, received_at)
         VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT (event_id) DO NOTHING`,
        [event.eventId, event.eventType, event.marketId, JSON.stringify(event.body), event.receivedAt],
      );
      return affected(written) === 1;
    },
    async readBetween(after, through, limit) {
      const found = await db.query<EventColumns>(
        `SELECT * FROM ${table} WHERE position > $1 AND position <= $2 ORDER BY position LIMIT $3`,
        [after, through, limit],
      );
      return found.rows.map((row) => ({
        position: exact(row.position), eventId: row.event_id, eventType: row.event_type, marketId: row.market_id,
        body: row.event, receivedAt: row.received_at,
      }));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Versions of the read model

type CheckpointColumns = {
  version: number; state: VersionRecord["state"]; high_water_position: string | null; rebuilt_through: string;
  unreadable_events: string; created_at: Date; activated_at: Date | null; retired_at: Date | null;
};

const recordOf = (row: CheckpointColumns): VersionRecord => ({
  version: row.version, state: row.state,
  highWaterPosition: row.high_water_position === null ? null : exact(row.high_water_position),
  rebuiltThrough: exact(row.rebuilt_through), unreadableEvents: exact(row.unreadable_events),
  createdAt: row.created_at, activatedAt: row.activated_at, retiredAt: row.retired_at,
});

function versionsOver(ground: Ground, schema: string): VersionRegistry {
  const { db } = ground;
  const table = `${schema}.projection_checkpoints`;
  const highest = `(SELECT coalesce(max(position), 0) FROM ${schema}.consumed_events)`;

  // A statement of its own: a statement sees what was committed when it began, which is before it got a lock.
  async function lock(): Promise<void> {
    needTransaction(ground);
    await db.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [PROJECTION_LOCK_CLASS, schema]);
  }

  const list = async (): Promise<VersionRecord[]> =>
    (await db.query<CheckpointColumns>(`SELECT * FROM ${table} ORDER BY version`)).rows.map(recordOf);

  return {
    list,
    async writeTargets() {
      needTransaction(ground);
      // Longer than the pool's limit, which is set twice, in the server and in pg, so this one wait lifts both.
      const wait = {
        text: "SELECT pg_advisory_xact_lock_shared($1, hashtext($2))",
        values: [PROJECTION_LOCK_CLASS, schema],
        query_timeout: WRITER_LOCK_WAIT_MS + 1000,
      };
      await db.query(`SET LOCAL statement_timeout = ${WRITER_LOCK_WAIT_MS}`);
      await db.query(wait);
      await db.query("SET LOCAL statement_timeout TO DEFAULT");
      const found = await db.query<{ version: number; state: string }>(`SELECT version, state FROM ${table} WHERE state <> 'retired'`);
      const versionIn = (state: string) => found.rows.find((row) => row.state === state)?.version;
      const active = versionIn("active");
      if (active === undefined) throw new Error(`${schema} has no active version`);
      return { active, building: versionIn("building") ?? null };
    },
    async holdWriters() {
      await lock();
      return list();
    },
    async startBuild(now) {
      needTransaction(ground);
      // Waits for every transaction that has appended an event, so all positions up to the highest are committed; two
      // starts also take turns here, before either looks for a building version.
      await db.query(`LOCK TABLE ${schema}.consumed_events IN EXCLUSIVE MODE`);
      // A batch holds this until its progress is committed; without it a restart could be overwritten by that progress.
      // Taken second, as live writers append before they take their share of it.
      await lock();
      const [building] = (await db.query<CheckpointColumns>(`SELECT * FROM ${table} WHERE state = 'building'`)).rows;
      const start = buildStartFor(building && { unreadableEvents: exact(building.unreadable_events) });
      if (start === "resumed") return { record: recordOf(building!), start };
      const written = await db.query<CheckpointColumns>(
        start === "restarted"
          ? `UPDATE ${table} SET rebuilt_through = 0, unreadable_events = 0, high_water_position = ${highest}
              WHERE state = 'building' RETURNING *`
          : `INSERT INTO ${table} (version, state, high_water_position, created_at)
             SELECT max(version) + 1, 'building', ${highest}, $1::timestamptz FROM ${table} RETURNING *`,
        start === "restarted" ? [] : [now],
      );
      return { record: recordOf(written.rows[0]!), start };
    },
    async recordProgress(version, through, unreadable) {
      needTransaction(ground);
      const written = await db.query(
        `UPDATE ${table} SET rebuilt_through = $2, unreadable_events = unreadable_events + $3 WHERE version = $1 AND state = 'building'`,
        [version, through, unreadable],
      );
      if (affected(written) !== 1) throw new Error(`Version ${version} is not being built`);
    },
    async promote(version, now) {
      needTransaction(ground);
      // The old one first: the index allows one active version at any moment.
      const retired = await db.query<{ version: number }>(
        `UPDATE ${table} SET state = 'retired', retired_at = $1 WHERE state = 'active' RETURNING version`,
        [now],
      );
      const activated = await db.query(`UPDATE ${table} SET state = 'active', activated_at = $2 WHERE version = $1 AND state = 'building'`, [
        version,
        now,
      ]);
      // Throwing rolls the retirement back.
      if (affected(activated) !== 1) throw new Error(`Version ${version} is not being built`);
      return retired.rows[0]!.version;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Summaries and price points

type SummaryColumns = {
  market_id: string; market_version: string; status: MarketStatus | null; question: string | null; close_time: Date | null;
  starting_price_micro: number | null; opened_at: Date | null; closed_at: Date | null; outcome: Outcome | null; resolved_at: Date | null;
  last_trade_sequence: string | null; last_price_micro: number | null; last_trade_at: Date | null; trade_count: string; volume_micro: string;
};

const SUMMARY_COLUMNS =
  "market_id, market_version, status, question, close_time, starting_price_micro, opened_at, closed_at, outcome, resolved_at, " +
  "last_trade_sequence, last_price_micro, last_trade_at, trade_count, volume_micro";

/** `question` stands for the whole opening group: the table keeps it null or set together. */
const LISTED = "status IS NOT NULL AND question IS NOT NULL";

const summaryOf = (row: SummaryColumns): MarketSummary => ({
  marketId: row.market_id,
  version: exact(row.market_version),
  status: row.status,
  opening:
    row.question === null
      ? null
      : { question: row.question, closeTime: row.close_time!, startingPriceMicro: row.starting_price_micro!, at: row.opened_at! },
  closedAt: row.closed_at,
  resolution: row.outcome === null ? null : { outcome: row.outcome, at: row.resolved_at! },
  lastTrade:
    row.last_trade_sequence === null
      ? null
      : { sequence: exact(row.last_trade_sequence), yesPriceMicro: row.last_price_micro!, at: row.last_trade_at! },
  tradeCount: exact(row.trade_count),
  volumeMicro: exact(row.volume_micro),
});

type PointColumns = { market_id: string; sequence: string; priced_at: Date; yes_price_micro: number; volume_micro: string };

const POINT_COLUMNS = "market_id, sequence, priced_at, yes_price_micro, volume_micro";

function writerOver(ground: Ground, schema: string): ProjectionWriter {
  const { db } = ground;
  const summaries = `${schema}.market_summaries`;
  const points = `${schema}.price_points`;
  return {
    async lockSummary(version, marketId) {
      needTransaction(ground);
      // The insert waits for another transaction that is making the same row, and the select then sees it.
      await db.query(
        `INSERT INTO ${summaries} (projection_version, market_id, market_version, trade_count, volume_micro)
         VALUES ($1, $2, 0, 0, 0) ON CONFLICT DO NOTHING`,
        [version, marketId],
      );
      const found = await db.query<SummaryColumns>(
        `SELECT ${SUMMARY_COLUMNS} FROM ${summaries} WHERE projection_version = $1 AND market_id = $2 FOR UPDATE`,
        [version, marketId],
      );
      return summaryOf(found.rows[0]!);
    },
    async saveSummary(version, summary) {
      const { opening, resolution, lastTrade } = summary;
      await db.query(
        `UPDATE ${summaries}
            SET market_version = $3, status = $4, question = $5, close_time = $6, starting_price_micro = $7, opened_at = $8,
                closed_at = $9, outcome = $10, resolved_at = $11, last_trade_sequence = $12, last_price_micro = $13,
                last_trade_at = $14, trade_count = $15, volume_micro = $16
          WHERE projection_version = $1 AND market_id = $2`,
        [
          version, summary.marketId, summary.version, summary.status, opening?.question, opening?.closeTime,
          opening?.startingPriceMicro, opening?.at, summary.closedAt, resolution?.outcome, resolution?.at, lastTrade?.sequence,
          lastTrade?.yesPriceMicro, lastTrade?.at, summary.tradeCount, summary.volumeMicro,
        ],
      );
    },
    async insertPoint(version, point) {
      const written = await db.query(
        `INSERT INTO ${points} (projection_version, ${POINT_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
        [version, point.marketId, point.sequence, point.at, point.yesPriceMicro, point.volumeMicro],
      );
      return affected(written) === 1;
    },
    async findPoint(version, marketId, sequence) {
      const found = await db.query<PointColumns>(
        `SELECT ${POINT_COLUMNS} FROM ${points} WHERE projection_version = $1 AND market_id = $2 AND sequence = $3`,
        [version, marketId, sequence],
      );
      const [row] = found.rows;
      if (row === undefined) return null;
      return {
        marketId: row.market_id, sequence: exact(row.sequence), at: row.priced_at, yesPriceMicro: row.yes_price_micro,
        volumeMicro: exact(row.volume_micro),
      };
    },
  };
}

function upkeepOver(ground: Ground, schema: string): VersionUpkeep {
  const { db } = ground;
  const summaries = `${schema}.market_summaries`;
  const points = `${schema}.price_points`;
  return {
    async countRows(version) {
      const [row] = (
        await db.query<{ summaries: string; points: string }>(
          `SELECT (SELECT count(*) FROM ${summaries} WHERE projection_version = $1) AS summaries,
                  (SELECT count(*) FROM ${points} WHERE projection_version = $1) AS points`,
          [version],
        )
      ).rows;
      return { summaries: exact(row!.summaries), points: exact(row!.points) };
    },
    async differingMarkets(a, b, limit) {
      // EXCEPT treats two nulls as equal, which "<>" would not.
      const difference = (table: string, columns: string, one: string, other: string) =>
        `(SELECT ${columns} FROM ${table} WHERE projection_version = ${one}
          EXCEPT SELECT ${columns} FROM ${table} WHERE projection_version = ${other})`;
      const parts = [
        [summaries, SUMMARY_COLUMNS],
        [points, POINT_COLUMNS],
      ].flatMap(([table, columns]) => [difference(table!, columns!, "$1", "$2"), difference(table!, columns!, "$2", "$1")]);
      const found = await db.query<{ market_id: string }>(
        `SELECT DISTINCT market_id FROM (${parts.map((part) => `SELECT market_id FROM ${part} AS d`).join(" UNION ALL ")}) AS differing
          ORDER BY market_id LIMIT $3`,
        [a, b, limit],
      );
      return found.rows.map((row) => row.market_id);
    },
    async deleteRetired(version, limit) {
      needTransaction(ground);
      // Two at once would pick the same points, and the one that waited would go on to summaries that still have some.
      const retired = await db.query(`SELECT 1 FROM ${schema}.projection_checkpoints WHERE version = $1 AND state = 'retired' FOR UPDATE`, [version]);
      if (retired.rows.length === 0) return 0;
      let deleted = 0;
      for (const table of [points, summaries]) {
        const gone = await db.query(
          `DELETE FROM ${table} WHERE ctid = ANY (ARRAY(
             SELECT ctid FROM ${table}
              WHERE projection_version = $1
              LIMIT $2))`,
          [version, limit - deleted],
        );
        deleted += affected(gone);
      }
      return deleted;
    },
  };
}

function queriesOver(db: Db, schema: string): MarketQueries {
  // Part of each statement, so that one read never sees two versions, also while another takes over.
  const active = `projection_version = (SELECT version FROM ${schema}.projection_checkpoints WHERE state = 'active')`;
  const summaries = `${schema}.market_summaries`;
  const points = `${schema}.price_points`;

  async function selectSummaries(condition: string, values: unknown[]): Promise<MarketSummary[]> {
    const found = await db.query<SummaryColumns>(`SELECT ${SUMMARY_COLUMNS} FROM ${summaries} WHERE ${active} AND ${condition}`, values);
    return found.rows.map(summaryOf);
  }

  return {
    async findMarket(marketId) {
      // What is no UUID is no id; asking would only make the database raise a type error.
      if (!isUuid(marketId)) return null;
      return (await selectSummaries("market_id = $1", [marketId]))[0] ?? null;
    },
    async listMarkets({ status, beforeId, limit }) {
      if (beforeId !== null && !isUuid(beforeId)) return [];
      return selectSummaries(
        `${LISTED} AND ($1::text IS NULL OR status = $1) AND ($2::uuid IS NULL OR market_id < $2) ORDER BY market_id DESC LIMIT $3`,
        [status, beforeId, limit],
      );
    },
    findListed: (marketIds) => selectSummaries(`${LISTED} AND market_id = ANY($1::uuid[])`, [marketIds.filter(isUuid)]),
    async hasPoint(marketId, sequence) {
      if (!isUuid(marketId)) return false;
      const found = await db.query(`SELECT 1 FROM ${points} WHERE ${active} AND market_id = $1 AND sequence = $2`, [marketId, sequence]);
      return affected(found) > 0;
    },
    async priceSlices(starts, { interval, to, limit }) {
      const slices = new Map<string, PriceSlice>([...starts.keys()].map((id) => [id, { previousCloseYesMicro: null, candles: [] }]));
      const ids = [...starts.keys()].filter(isUuid);
      // Buckets counted from the epoch, as bucketStart counts them; open and close follow the sequence. A market
      // without a candle still gives its one row, for the price before.
      const found = await db.query<{
        n: string; previous: number | null; start: Date | null; open: number; high: number; low: number; close: number; volume: string; trades: string;
      }>(
        `SELECT wanted.n, earlier.yes_price_micro AS previous, candle.*
           FROM unnest($1::uuid[], $2::timestamptz[]) WITH ORDINALITY AS wanted(market_id, since, n)
           LEFT JOIN LATERAL (
             SELECT yes_price_micro FROM ${points}
              WHERE ${active} AND market_id = wanted.market_id AND priced_at < wanted.since
              ORDER BY priced_at DESC, sequence DESC LIMIT 1
           ) AS earlier ON true
           LEFT JOIN LATERAL (
             SELECT date_bin($3::interval, priced_at, 'epoch'::timestamptz) AS start,
                    (array_agg(yes_price_micro ORDER BY sequence))[1] AS open,
                    max(yes_price_micro) AS high,
                    min(yes_price_micro) AS low,
                    (array_agg(yes_price_micro ORDER BY sequence DESC))[1] AS close,
                    sum(volume_micro) AS volume,
                    count(*) FILTER (WHERE sequence > 0) AS trades
               FROM ${points}
              WHERE ${active} AND market_id = wanted.market_id AND priced_at >= wanted.since AND priced_at < $4
              GROUP BY start
              ORDER BY start
              LIMIT $5
           ) AS candle ON true
          ORDER BY wanted.n, candle.start`,
        [ids, ids.map((id) => starts.get(id)), `${bucketWidthMs(interval)} milliseconds`, to, limit],
      );
      for (const row of found.rows) {
        const slice = slices.get(ids[Number(row.n) - 1] ?? "");
        if (slice === undefined) continue;
        slice.previousCloseYesMicro = row.previous;
        if (row.start === null) continue;
        slice.candles.push({
          start: row.start, openYesMicro: row.open, highYesMicro: row.high, lowYesMicro: row.low, closeYesMicro: row.close,
          volumeMicro: exact(row.volume), trades: exact(row.trades),
        });
      }
      return slices;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The store

function serviceOver(ground: Ground, logger: Logger, folders: MigrationFolders): ServiceData {
  return { tenants: directoryOver(ground, logger, folders), inbox: inboxOver(ground.db), parking: parkingOver(ground.db) };
}

function tenantOver(ground: Ground, schema: string, logger: Logger, folders: MigrationFolders): TenantData {
  return {
    ...serviceOver(ground, logger, folders),
    eventLog: eventLogOver(ground.db, schema),
    versions: versionsOver(ground, schema),
    writer: writerOver(ground, schema),
    upkeep: upkeepOver(ground, schema),
    queries: queriesOver(ground.db, schema),
  };
}

export class PostgresStore implements Store {
  readonly direct: ServiceData;
  /**
   * Registered tenants whose schema this process has brought up to date, by the check that is running or has finished.
   * Only the upgrade is remembered: whether the tenant is registered and its schema there is read each time, because an
   * organization can be removed, and a schema lost.
   */
  private readonly checked = new Map<string, Promise<void>>();
  private readonly onPool: Ground;

  constructor(
    private readonly pool: pg.Pool,
    private readonly logger: Logger = quiet,
    private readonly folders: MigrationFolders = MIGRATIONS_DIRS,
    private readonly missing = new MissingSchemas(logger),
  ) {
    this.onPool = { db: pool, inTransaction: false };
    this.direct = serviceOver(this.onPool, logger, folders);
  }

  transaction<T>(work: (data: ServiceData) => Promise<T>): Promise<T> {
    return this.withTransaction((ground) => work(serviceOver(ground, this.logger, this.folders)));
  }

  async findTenant(tenantId: string): Promise<TenantStore | null> {
    if (!isUuid(tenantId)) return null;
    const id = tenantId.toLowerCase();
    const state = await tenantState(this.pool, id);
    // Restored from a backup, its schema may be older again.
    if (state !== "ready") this.checked.delete(id);
    if (state === "unknown") return null;
    if (state === "missing") {
      this.missing.found(tenantSchemaName(id));
      throw new TenantSchemaMissing();
    }
    this.missing.restored(tenantSchemaName(id));
    await this.upgradeOnFirstUse(id);
    return this.storeOf(id);
  }

  async ensureTenant(tenantId: string, now: Date): Promise<TenantStore> {
    const found = await this.findTenant(tenantId);
    if (found !== null) return found;
    await this.transaction(({ tenants }) => tenants.provision(tenantId, now));
    return this.storeOf(tenantId.toLowerCase());
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  private storeOf(tenantId: string): TenantStore {
    const schema = tenantSchemaName(tenantId);
    return {
      tenantId,
      direct: tenantOver(this.onPool, schema, this.logger, this.folders),
      transaction: (work) => this.withTransaction((ground) => work(tenantOver(ground, schema, this.logger, this.folders))),
    };
  }

  private upgradeOnFirstUse(id: string): Promise<void> {
    let check = this.checked.get(id);
    if (check === undefined) {
      check = upgradeTenantSchema(this.pool, id, this.logger, this.folders).then(
        () => undefined,
        (error: unknown) => {
          // A failed check is repeated by the next call.
          this.checked.delete(id);
          if (!isLockTimeout(error)) throw error;
          this.logger.warn({ err: error, tenantId: id }, "A tenant's schema could not be upgraded yet");
          throw new TenantNotReady();
        },
      );
      this.checked.set(id, check);
    }
    return check;
  }

  /** BEGIN, the work and COMMIT on one connection; any throw rolls back. */
  private withTransaction<T>(work: (ground: Ground) => Promise<T>): Promise<T> {
    return withClient(this.pool, async (client, discard) => {
      try {
        await client.query("BEGIN");
        const result = await work({ db: client, inTransaction: true });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        // A silent server would let the rollback wait as well; closing the connection rolls back too. If the rollback
        // fails, the connection is gone or in an unknown state.
        if (!connectionSilent(error)) await client.query("ROLLBACK").catch(discard);
        throw error;
      }
    });
  }
}

/**
 * The connection pool. A server that drops an idle connection makes the pool emit "error", which would end the
 * process if nobody listened; here it is logged and the pool connects again when it is next needed.
 *
 * A connection that cannot be had within 3 s fails the request, and so does a statement after `statementTimeoutMs`.
 * The server ends it, and pg itself a second later when the server says nothing at all (it hangs, or the network to it
 * is gone). A transaction nobody goes on with ends too.
 */
export function createPool(connectionString: string, max: number, logger: Logger = quiet, statementTimeoutMs = 5000): pg.Pool {
  return listened(
    new pg.Pool({
      connectionString,
      max,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30_000,
      statement_timeout: statementTimeoutMs,
      query_timeout: statementTimeoutMs + 1000,
      idle_in_transaction_session_timeout: Math.max(10_000, 2 * statementTimeoutMs),
    }),
    logger,
  );
}

/** One connection without those limits: a migration, or the wait for another instance's, may take longer. */
export const createMigrationPool = (connectionString: string, logger: Logger = quiet): pg.Pool =>
  listened(new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3000 }), logger);

function listened(pool: pg.Pool, logger: Logger): pg.Pool {
  pool.on("error", (error) => logger.warn({ err: error }, "An idle database connection failed"));
  // A server that ends a connection in the moment it opens: the pool has taken its own listener off by then, and
  // withClient's is not on yet. The next statement fails, and the pool drops the connection.
  pool.on("connect", (client) => client.on("error", () => undefined));
  return pool;
}
