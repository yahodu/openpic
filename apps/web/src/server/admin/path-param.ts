import { ObjectId } from "mongodb";

import { appError } from "@/server/http/errors";

/**
 * The id a dynamic admin route addresses (OP-144, ADR-1007).
 *
 * A handler under `/{id}` or `/{id}/ban` reads its path parameter from the
 * request, because the shared pipeline maps the template but does not surface
 * the match. A segment that is not a 24-hex id names nothing, which is the same
 * `404 not_found` a well-formed id with no row answers.
 */

/** A 24-hex ObjectId. */
const OBJECT_ID_HEX = /^[0-9a-f]{24}$/i;

/**
 * Read an ObjectId path parameter.
 *
 * @param request - The inbound request.
 * @param fromEnd - `0` for the last segment, `1` for the one before it.
 * @returns The parsed ObjectId.
 * @throws {AppError} `not_found` (`404`) when the segment is not a 24-hex id.
 */
export function pathObjectId(request: Request, fromEnd = 0): ObjectId {
  const segments = new URL(request.url).pathname.split("/").filter((segment) => segment !== "");
  const raw = segments[segments.length - 1 - fromEnd] ?? "";
  if (!OBJECT_ID_HEX.test(raw)) {
    throw appError("not_found");
  }
  return new ObjectId(raw);
}

/**
 * Read a string path parameter (a plan or price key).
 *
 * @param request - The inbound request.
 * @param fromEnd - `0` for the last segment, `1` for the one before it.
 * @returns The decoded segment.
 * @throws {AppError} `not_found` (`404`) when the segment is absent.
 */
export function pathSegment(request: Request, fromEnd = 0): string {
  const segments = new URL(request.url).pathname.split("/").filter((segment) => segment !== "");
  const raw = segments[segments.length - 1 - fromEnd] ?? "";
  if (raw === "") {
    throw appError("not_found");
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    throw appError("not_found");
  }
}
