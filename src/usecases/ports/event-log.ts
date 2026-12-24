// Every event a tenant was sent, kept as it arrived, so that a later version of the service can project it again.

export interface ReceivedEvent {
  eventId: string;
  eventType: string;
  marketId: string | null;
  /** The whole CloudEvent. */
  body: Record<string, unknown>;
  receivedAt: Date;
}

export interface LoggedEvent extends ReceivedEvent {
  /** Grows with every append, with gaps: never a count. */
  position: number;
}

export interface EventLog {
  /** False when the event id is logged already. */
  append(event: ReceivedEvent): Promise<boolean>;
  /** The events with after < position <= through, oldest first, at most `limit`. */
  readBetween(after: number, through: number, limit: number): Promise<LoggedEvent[]>;
}
