/**
 * The WhatsApp reachability probe (OP-141, contract §1.1; ADR-1004 D4).
 *
 * A phased stub: the port is what a later Meta/Novu-backed adapter implements,
 * and today's memory implementation is what the route calls. The control
 * surface (`memoryWhatsAppProbe`) is what a spec drives, so the route's own
 * behaviour — it probes *this caller's* phone and persists the answer — is
 * measurable without a provider.
 */

/** The port the probe route depends on. */
export interface WhatsAppCapabilityProbe {
  /**
   * Ask whether a phone number can receive WhatsApp messages.
   *
   * @param phoneNumber - The caller's number, as stored (E.164, unchanged).
   * @returns The measured reachability.
   */
  probe(phoneNumber: string): Promise<{ readonly capable: boolean }>;
}

/** The memory implementation plus the control surface a spec drives. */
export interface MemoryWhatsAppProbe extends WhatsAppCapabilityProbe {
  /**
   * Register the answer a probe returns for one number.
   *
   * @param phoneNumber - The key, exactly as stored on the account.
   * @param capable - The answer the next probe returns.
   */
  setCapableFor(phoneNumber: string, capable: boolean): void;
  /**
   * Make the next probe reject, as an unreachable provider would.
   *
   * @param error - The failure the next probe throws.
   */
  failNext(error: Error): void;
  /** Forget every registered answer and any pending failure. */
  reset(): void;
}

/** The registered answers, keyed by the number as stored. */
const capableByPhone = new Map<string, boolean>();

/** The failure `failNext` armed for the next probe only. */
let nextFailure: Error | undefined;

/**
 * The in-process stub. An unregistered number answers `false`: a stub must not
 * claim reachability for a number nobody registered.
 */
export const memoryWhatsAppProbe: MemoryWhatsAppProbe = {
  probe(phoneNumber) {
    if (nextFailure !== undefined) {
      const error = nextFailure;
      nextFailure = undefined;
      return Promise.reject(error);
    }
    return Promise.resolve({ capable: capableByPhone.get(phoneNumber) ?? false });
  },
  setCapableFor(phoneNumber, capable) {
    capableByPhone.set(phoneNumber, capable);
  },
  failNext(error) {
    nextFailure = error;
  },
  reset() {
    capableByPhone.clear();
    nextFailure = undefined;
  },
};

/**
 * The composition root the route calls.
 *
 * @returns The configured probe; the memory stub until a real adapter lands
 *   behind the same port.
 */
export function getWhatsAppCapabilityProbe(): WhatsAppCapabilityProbe {
  return memoryWhatsAppProbe;
}
