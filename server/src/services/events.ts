/**
 * In-process event bus: cart and order changes are published here and pushed
 * to the user's browser over SSE (/api/events). One server instance is enough
 * for this project; with several instances this would become Postgres LISTEN/NOTIFY.
 */
import { EventEmitter } from 'node:events';

export type UserEvent =
  | { type: 'cart'; cart: unknown }
  | { type: 'order'; order: unknown };

const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publish(userId: string, event: UserEvent) {
  bus.emit(userId, event);
}

export function subscribe(userId: string, fn: (e: UserEvent) => void): () => void {
  bus.on(userId, fn);
  return () => bus.off(userId, fn);
}
