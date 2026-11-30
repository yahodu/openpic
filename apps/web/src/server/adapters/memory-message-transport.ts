/**
 * In-memory outbox transport (OP-92 §2, ADR-0074).
 *
 * A test/e2e `MessageTransport` that records every rendered {@link OutboundMessage}
 * in call order and mints a per-send provider id. Each factory call returns a
 * fresh, isolated outbox.
 *
 * Deliberately named `memoryMessageTransport` — **not** `memoryTransport`, which
 * `@/server/logging` already exports (the memory *log sink*, whose `entries`
 * hold log lines). The two ports must never be conflated.
 */
import type {
  MessageTransport,
  OutboundMessage,
  TransportReceipt,
  WebhookHeaders,
} from "../notifications/message-transport";
import { verifySvixDelivery } from "./svix-signature";

/** A transport that also exposes the messages it accepted. */
export interface MemoryMessageTransport extends MessageTransport {
  readonly outbox: readonly OutboundMessage[];
}

/** Options for {@link memoryMessageTransport}. */
export interface MemoryMessageTransportOptions {
  /** The Svix signing secret the composition root hands in. */
  readonly webhookSecret?: string;
}

/**
 * Build an isolated in-memory outbox transport.
 *
 * `verifyWebhook` mirrors the Novu adapter's Svix scheme with the same
 * configured secret (ADR-1000 D2); absent or blank refuses every delivery.
 *
 * @param options - The signing secret the adapter verifies against.
 * @returns The transport, with its inspectable `outbox`.
 */
export function memoryMessageTransport(
  options: MemoryMessageTransportOptions = {}
): MemoryMessageTransport {
  const outbox: OutboundMessage[] = [];
  let sequence = 0;

  return {
    verifyWebhook(rawBody: string, headers: WebhookHeaders): boolean {
      return verifySvixDelivery({ secret: options.webhookSecret ?? "", rawBody, headers });
    },
    get outbox(): readonly OutboundMessage[] {
      return outbox;
    },
    send(message: OutboundMessage): Promise<TransportReceipt> {
      outbox.push(message);
      sequence += 1;
      return Promise.resolve({ providerMessageId: `memory-${String(sequence)}` });
    },
  };
}
