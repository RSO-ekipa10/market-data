import { Counter, Histogram } from "prom-client";
import type { Registry } from "prom-client";
import { RECORD_RESULTS } from "../../usecases/ports/metrics.js";
import type { ProjectionMeter } from "../../usecases/ports/metrics.js";

/** The label of a code that is not in the list, so that no request can add a series. */
const UNKNOWN_CODE = "unknown";

export interface MarketDataMetrics {
  projection: ProjectionMeter;
  /** Counts one entry of the `errors` of a GraphQL answer. */
  graphqlError: (code: string) => void;
}

/** The series that only this service has, on the registry of the request metrics. */
export function createMarketDataMetrics(registry: Registry, errorCodes: readonly string[]): MarketDataMetrics {
  const events = new Counter({
    name: "market_data_projection_events_total",
    help: "Consumed market and trade events by what became of them.",
    labelNames: ["result"],
    registers: [registry],
  });
  const gaps = new Histogram({
    name: "market_data_projection_trade_sequence_gap",
    help: "Trades of the market not yet seen below its highest sequence, at each trade that changed the read model.",
    buckets: [0, 1, 2, 5, 10, 25, 50, 100],
    registers: [registry],
  });
  const errors = new Counter({
    name: "graphql_errors_total",
    help: "Errors in the answers of the GraphQL endpoint by code.",
    labelNames: ["code"],
    registers: [registry],
  });
  // A series that first appears at 1 shows no increase, so an alert on one would miss the first error.
  for (const result of RECORD_RESULTS) events.inc({ result }, 0);
  for (const code of errorCodes) errors.inc({ code }, 0);

  return {
    projection: {
      recorded: (result, missingTrades) => {
        events.inc({ result });
        if (missingTrades !== null) gaps.observe(missingTrades);
      },
    },
    graphqlError: (code) => errors.inc({ code: errorCodes.includes(code) ? code : UNKNOWN_CODE }),
  };
}
