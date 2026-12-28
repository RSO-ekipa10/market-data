// Bookkeeping of the messages the service consumes, shared by all tenants.

export interface InboxEntry {
  consumer: string;
  eventId: string;
  eventType: string;
  processedAt: Date;
}

export interface Inbox {
  /** False when this consumer has processed the event before. */
  markProcessed(entry: InboxEntry): Promise<boolean>;
  /** Whether it has, for a caller that must not do anything for an event it has seen. */
  wasProcessed(consumer: string, eventId: string): Promise<boolean>;
  isEmpty(): Promise<boolean>;
  /** Removes the entries processed before a time; returns how many. */
  forgetBefore(time: Date): Promise<number>;
}

/** A message set aside, keyed by its consumer and its sequence in the stream. */
export interface ParkedMessage {
  consumer: string;
  streamSequence: number;
  subject: string;
  payload: Uint8Array;
  /** Kept as `parkedReason` makes it. */
  reason: string;
  deliveries: number;
  parkedAt: Date;
}

/** Where a parked message stands in the order of `list`. */
export type ParkedPosition = Pick<ParkedMessage, "parkedAt" | "consumer" | "streamSequence">;

export interface ParkingLot {
  /**
   * Parking a message again updates the reason, the count and the time. Another payload under the same key is refused: a
   * stream that was created again numbers its messages from 1.
   */
  park(message: ParkedMessage): Promise<void>;
  /**
   * Oldest first; of every consumer when `consumer` is null. With `after`, a message listed before, only those that
   * follow it, so that a long lot can be read in pages.
   */
  list(consumer: string | null, limit: number, after?: ParkedPosition): Promise<ParkedMessage[]>;
  remove(consumer: string, streamSequence: number): Promise<void>;
}
