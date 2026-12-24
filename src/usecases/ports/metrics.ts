/**
 * What became of a consumed event of the MARKETS or TRADING stream. "applied": the active version changed. "unchanged":
 * the event is kept but added nothing to it. "not_projected": it is kept for a later version of the service to read.
 * "duplicate": it was received before.
 */
export const RECORD_RESULTS = ["applied", "unchanged", "not_projected", "duplicate"] as const;
export type RecordResult = (typeof RECORD_RESULTS)[number];

export interface ProjectionMeter {
  /**
   * Told of each event once its transaction has committed. `missingTrades` is how many trades below the market's highest
   * sequence have not arrived, and null unless the event was a trade that changed the active version.
   */
  recorded(result: RecordResult, missingTrades: number | null): void;
}
