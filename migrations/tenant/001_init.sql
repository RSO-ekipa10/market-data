-- The tables of one tenant. The tenant's schema is the whole search path while this runs, so nothing is qualified.
-- Prices are microcredits per share of YES and volumes are microcredits (ADR-055). The constraints repeat what the
-- domain already guarantees, so that a bug stops here instead of spoiling a summary.

-- The versions of the read model (ADR-032, ADR-058). Reads use the one active version. A rebuild fills a building one
-- beside it and then takes its place.
CREATE TABLE projection_checkpoints (
    version             integer     PRIMARY KEY CHECK (version > 0),
    state               text        NOT NULL CHECK (state IN ('building', 'active', 'retired')),
    -- The highest consumed_events position when the build started; null for the first version, which is filled live.
    high_water_position bigint,
    -- The position of the last stored event the build has read. Positions have gaps, so this is not a count.
    rebuilt_through     bigint      NOT NULL DEFAULT 0,
    unreadable_events   bigint      NOT NULL DEFAULT 0,
    created_at          timestamptz NOT NULL,
    activated_at        timestamptz,
    retired_at          timestamptz,
    CHECK ((state = 'building') = (activated_at IS NULL)),
    CHECK ((state = 'retired') = (retired_at IS NOT NULL))
);

CREATE UNIQUE INDEX projection_checkpoints_one_active ON projection_checkpoints (state) WHERE state = 'active';
CREATE UNIQUE INDEX projection_checkpoints_one_building ON projection_checkpoints (state) WHERE state = 'building';

INSERT INTO projection_checkpoints (version, state, created_at, activated_at) VALUES (1, 'active', now(), now());

-- Every consumed event of the tenant, projected or not, as it arrived. A rebuild reads it, so it is never purged.
CREATE TABLE consumed_events (
    position    bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id    uuid        NOT NULL UNIQUE,
    event_type  text        NOT NULL,
    market_id   uuid,
    event       jsonb       NOT NULL,
    received_at timestamptz NOT NULL
);

-- Append-only. This catches a mistake; it is no defence against the owner of the table.
CREATE FUNCTION consumed_events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    RAISE EXCEPTION 'consumed_events is append-only: % is refused', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER consumed_events_rows_stay
    BEFORE UPDATE OR DELETE OR TRUNCATE ON consumed_events
    FOR EACH STATEMENT EXECUTE FUNCTION consumed_events_append_only();

CREATE TABLE market_summaries (
    projection_version   integer NOT NULL REFERENCES projection_checkpoints (version),
    market_id            uuid    NOT NULL,
    -- markets' version of the market; 0, with a null status, while no lifecycle event has arrived.
    market_version       bigint  NOT NULL CHECK (market_version >= 0),
    status               text    CHECK (status IN ('open', 'closed', 'resolved')),
    question             text    CHECK (char_length(question) BETWEEN 1 AND 200),
    close_time           timestamptz,
    starting_price_micro integer CHECK (starting_price_micro BETWEEN 10000 AND 990000 AND starting_price_micro % 10000 = 0),
    opened_at            timestamptz,
    closed_at            timestamptz,
    outcome              text    CONSTRAINT market_summaries_outcome_values CHECK (outcome IN ('YES', 'NO')),
    resolved_at          timestamptz,
    last_trade_sequence  bigint,
    last_price_micro     integer CHECK (last_price_micro BETWEEN 10000 AND 990000),
    last_trade_at        timestamptz,
    trade_count          bigint  NOT NULL CHECK (trade_count >= 0),
    volume_micro         bigint  NOT NULL CHECK (volume_micro >= 0),
    PRIMARY KEY (projection_version, market_id),
    CHECK ((market_version = 0) = (status IS NULL)),
    CHECK ((outcome IS NOT NULL) = (status IS NOT DISTINCT FROM 'resolved')),
    CHECK ((outcome IS NULL) = (resolved_at IS NULL)),
    CHECK (num_nulls(question, close_time, starting_price_micro, opened_at) IN (0, 4)),
    CHECK (num_nulls(last_trade_sequence, last_price_micro, last_trade_at) IN (0, 3)),
    CHECK ((trade_count = 0) = (last_trade_sequence IS NULL)),
    CHECK (trade_count <= last_trade_sequence)
);

-- The market list: newest first (market ids are UUIDv7), optionally of one status.
CREATE INDEX market_summaries_listed_idx ON market_summaries (projection_version, market_id)
    WHERE status IS NOT NULL AND question IS NOT NULL;
CREATE INDEX market_summaries_listed_status_idx ON market_summaries (projection_version, status, market_id)
    WHERE status IS NOT NULL AND question IS NOT NULL;

CREATE TABLE price_points (
    projection_version integer     NOT NULL,
    market_id          uuid        NOT NULL,
    -- 0 for the starting price, else the trade's number in its market.
    sequence           bigint      NOT NULL CHECK (sequence >= 0),
    priced_at          timestamptz NOT NULL,
    yes_price_micro    integer     NOT NULL CHECK (yes_price_micro BETWEEN 10000 AND 990000),
    volume_micro       bigint      NOT NULL CHECK (volume_micro >= 0),
    PRIMARY KEY (projection_version, market_id, sequence),
    FOREIGN KEY (projection_version, market_id) REFERENCES market_summaries (projection_version, market_id),
    CHECK (sequence > 0 OR volume_micro = 0)
);

CREATE INDEX price_points_time_idx ON price_points (projection_version, market_id, priced_at, sequence);
