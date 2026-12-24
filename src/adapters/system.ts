import type { Clock } from "../usecases/ports/runtime.js";

export const systemClock: Clock = { now: () => new Date() };
