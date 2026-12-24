-- What no single tenant owns. The read model and the events it is built from exist once per tenant schema
-- (migrations/tenant). The service publishes nothing, so there is no outbox.

-- The tenants that have a schema. A row is written in the transaction that creates the schema, and the startup
-- migration brings every registered schema up to date.
CREATE TABLE shared.tenant_registry (
    tenant_id   uuid        PRIMARY KEY,
    schema_name text        NOT NULL UNIQUE,
    created_at  timestamptz NOT NULL,
    CONSTRAINT tenant_registry_schema_of_id CHECK (schema_name = 'tenant_' || replace(tenant_id::text, '-', ''))
);

-- The events a consumer has processed (ADR-053): a second delivery finds its id and changes nothing.
CREATE TABLE shared.inbox (
    consumer     text        NOT NULL,
    event_id     uuid        NOT NULL,
    event_type   text        NOT NULL,
    processed_at timestamptz NOT NULL,
    PRIMARY KEY (consumer, event_id)
);

CREATE INDEX inbox_processed_idx ON shared.inbox (processed_at);

-- Messages set aside so that they do not hold back the rest of their stream.
CREATE TABLE shared.parked_events (
    consumer        text        NOT NULL,
    stream_sequence bigint      NOT NULL CHECK (stream_sequence > 0),
    subject         text        NOT NULL,
    -- The body as it arrived. Bytes, because it need not be text that PostgreSQL accepts.
    payload         bytea       NOT NULL,
    reason          text        NOT NULL,
    deliveries      integer     NOT NULL CHECK (deliveries > 0),
    parked_at       timestamptz NOT NULL,
    PRIMARY KEY (consumer, stream_sequence)
);
