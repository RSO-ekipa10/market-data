import type { ProjectionEvent } from "../domain/consumed.js";
import { pointOf, updateSummary } from "../domain/projection.js";
import type { ProjectionWriter } from "./ports/read-model.js";

/**
 * Applies an event to one version of the read model, inside the caller's transaction. The live consumers and a rebuild
 * both go through here, so a rebuilt version equals a live one (ADR-032). Returns false when the event added nothing.
 */
export async function applyToVersion(writer: ProjectionWriter, version: number, event: ProjectionEvent): Promise<boolean> {
  // The summary is locked before the point is written, so two events of one market take turns.
  const summary = await writer.lockSummary(version, event.marketId);
  const point = pointOf(event);
  const isNewPoint = point !== null && (await writer.insertPoint(version, point));
  const updated = updateSummary(summary, event, isNewPoint);
  if (updated === summary) return false;
  await writer.saveSummary(version, updated);
  return true;
}
