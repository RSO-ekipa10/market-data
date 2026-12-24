import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createMarketDataMetrics } from "../../src/adapters/metrics/market-data-metrics.js";
import { readMarketMessage } from "../../src/domain/consumed.js";
import { RecordEvent } from "../../src/usecases/record-event.js";
import { createCore } from "../support/core.js";
import { marketClosed, marketOpened, tradeExecuted } from "../support/fakes.js";
import { samplesOf } from "../support/metrics.js";

/** The use case with the real meter on a memory store. */
function metered() {
  const registry = new Registry();
  const { store, clock, logger } = createCore();
  const recording = new RecordEvent({ store, clock, logger, meter: createMarketDataMetrics(registry, []).projection });
  return {
    async receive(body: Record<string, unknown>): Promise<void> {
      const event = readMarketMessage(body);
      if (event.disposition === "unattributable") throw new Error(event.reason);
      await recording.record({ consumer: "test", event, body });
    },
    async results(): Promise<Record<string, number>> {
      const samples = await samplesOf(registry, "market_data_projection_events_total");
      return Object.fromEntries(samples.map(({ labels, value }) => [String(labels["result"]), value]));
    },
    /** How many gaps were observed, and their total. */
    async gaps(): Promise<number[]> {
      const samples = await samplesOf(registry, "market_data_projection_trade_sequence_gap");
      // Without labels the count and the sum are the two samples that have no bucket.
      return samples.filter(({ labels }) => labels["le"] === undefined).map(({ value }) => value).reverse();
    },
  };
}

describe("the projection metrics", () => {
  it("count each event by what became of it, from a start at 0", async () => {
    const service = metered();
    expect(await service.results()).toEqual({ applied: 0, unchanged: 0, not_projected: 0, duplicate: 0 });

    const opened = marketOpened();
    await service.receive(opened);
    await service.receive(opened);
    await service.receive(marketClosed());
    await service.receive(marketClosed());
    await service.receive({ ...marketOpened(), type: "si.chance.markets.MarketCreated.v1" });

    expect(await service.results()).toEqual({ applied: 2, unchanged: 1, not_projected: 1, duplicate: 1 });
    expect(await service.gaps()).toEqual([0, 0]);
  });

  it("observe how many earlier trades are missing at each trade", async () => {
    const service = metered();
    await service.receive(marketOpened());

    await service.receive(tradeExecuted(3, 450_000));
    expect(await service.gaps()).toEqual([1, 2]);

    // The late trades fill the hole: one is still missing, then none.
    await service.receive(tradeExecuted(1, 420_000));
    await service.receive(tradeExecuted(2, 430_000));
    expect(await service.gaps()).toEqual([3, 3]);
  });
});
