import { type EventDecoder, EventId } from "@repo/core/domain/common/event";
import type { TodoEvent } from "@repo/core/domain/todo/events";
import type { OutboxEntry } from "../ports/outboxRepository";
import { todoEventDecoders } from "../todo/eventDecoders";

/** Every event type the template knows how to decode. */
export type AllDomainEvents = TodoEvent;

export type DefaultEventDecoderRegistry = {
  readonly [K in AllDomainEvents["type"]]: EventDecoder<
    Extract<AllDomainEvents, { type: K }>
  >;
};

// Caller-supplied registries are scoped to the closed `AllDomainEvents` set
// so an unknown key (e.g. a typo or a stale event name) cannot slip past the
// type fence. Add a new event type to `AllDomainEvents` before registering
// its decoder.
export type EventDecoderRegistry = Partial<DefaultEventDecoderRegistry>;

export const defaultEventDecoderRegistry = {
  ...todoEventDecoders,
} satisfies DefaultEventDecoderRegistry;

/**
 * Looks a decoder up by an at-rest / on-the-wire `type`, which is a
 * `string` the registry's keys cannot be proven to contain. This is the
 * single place that widens the typed registry to a string-keyed lookup;
 * an unknown type yields `undefined` and the caller decides whether that
 * is a per-row failure (the relay), a rejection (the server) or a row to
 * skip (a rebase).
 */
export function findDecoder(
  registry: EventDecoderRegistry,
  type: string,
): EventDecoder<AllDomainEvents> | undefined {
  return (
    registry as Readonly<
      Record<string, EventDecoder<AllDomainEvents> | undefined>
    >
  )[type];
}

/**
 * Decodes an at-rest outbox row into a typed domain event. Throws on an
 * unknown type or a payload the decoder rejects.
 */
export function decodeOutboxEntry(
  entry: OutboxEntry,
  registry: EventDecoderRegistry = defaultEventDecoderRegistry,
): AllDomainEvents {
  const decoder = findDecoder(registry, entry.type);
  if (decoder === undefined) {
    throw new Error(`No decoder registered for event type "${entry.type}"`);
  }
  return decoder(entry.payload, {
    id: EventId.create(entry.id),
    occurredAt: entry.occurredAt,
    aggregateId: entry.aggregateId,
  });
}
