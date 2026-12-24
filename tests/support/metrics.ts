import type { Registry } from "prom-client";

export interface Sample {
  labels: Record<string, unknown>;
  value: number;
}

/** What a scrape would read of one metric now. */
export async function samplesOf(registry: Registry, name: string): Promise<Sample[]> {
  const metric = registry.getSingleMetric(name);
  if (!metric) throw new Error(`The registry has no metric ${name}`);
  return (await metric.get()).values.map(({ labels, value }) => ({ labels: { ...labels }, value }));
}
