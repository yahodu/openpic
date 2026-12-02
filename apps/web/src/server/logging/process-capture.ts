import { memoryTransport } from "./transports/memory";
import type { MemoryTransport } from "./types";

/**
 * The process-wide log capture the test-only dump reads (OP-142 §8, ADR-1005 D6).
 *
 * A Playwright spec runs in another process from the `next start` server, so it
 * cannot read a `memoryTransport()` it built itself. The e2e-only dump endpoint
 * (`GET /api/v1/__test__/logs`) serves what this sink recorded, and only the
 * `test`/`e2e` logger attaches it — a deployed process never keeps a second copy
 * of its own log stream.
 *
 * shortcut: the buffer is uncapped, which is fine for a single e2e run; cap it
 * if a long-lived process ever attaches this sink.
 */
export const processLogCapture: MemoryTransport = memoryTransport();
