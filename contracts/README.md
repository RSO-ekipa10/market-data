# market-data contracts

What market-data serves and what it expects from the services that send it events.

| File | Contents |
|---|---|
| `openapi.yaml` | The HTTP API: routes, answers, errors, each with an example |
| `graphql/schema.graphql` | The same three reads as GraphQL queries |
| `asyncapi.yaml` | The five events the service reads and the fields it uses from each |
| `external/` | The publishers' own AsyncAPI files, kept here so that the tests run from this repository alone |

## Updating a copy

Copy the publisher's `contracts/asyncapi.yaml` over the file in `external/`, record the new SHA-256 below and run the
tests. When the publisher's repository is checked out next to this one, a test also reports a stale copy.

| Publisher | SHA-256 of the copy |
|---|---|
| markets | `07753f97026950180d1d550356678ab8c8070851bebe0cf7fb42706ac8473a72` |
| trading | `01aac4fcdd239901c10f5f986298c86f2c686668948e5fb09d006487368956fa` |
| tenants | `d5e9d6bc9482f7ecde16c7949cef1b2572d3d6e256aa951fcf02e204e18fe33b` |

Paths under `/v1` change only compatibly; a breaking change needs a new prefix. Errors are problem details (RFC 9457)
with a stable `code`; the GraphQL endpoint puts the same code into its errors. Its schema changes compatibly too.

Fields ending in `Micro` are exact integers in micro-units (ADR-055).
