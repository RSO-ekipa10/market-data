export type BuildStart = "started" | "resumed" | "restarted";

/** How a rebuild begins, given the version that is being built, if there is one (ADR-058). */
export function buildStartFor(building: { unreadableEvents: number } | undefined): BuildStart {
  if (building === undefined) return "started";
  return building.unreadableEvents > 0 ? "restarted" : "resumed";
}
