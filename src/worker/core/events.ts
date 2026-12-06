import { domainEventOutbox } from "../../../db/schema";
import type { Clock } from "./clock";
import type { Db, Tx } from "./db/client";

export interface DomainEvent {
  id: string;
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Transactional outbox. Publish inside the same transaction as the state change:
 * the event row commits or rolls back with it. A worker drains unprocessed rows.
 */
export async function publishEvent(db: Db | Tx, clock: Clock, event: DomainEvent): Promise<void> {
  await db.insert(domainEventOutbox).values({
    id: event.id,
    type: event.type,
    payload: event.payload,
    createdAt: clock.now(),
  });
}
