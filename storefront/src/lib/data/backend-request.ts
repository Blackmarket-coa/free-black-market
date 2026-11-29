import "server-only"

import { logger } from "../logger"

/**
 * One request to the backend that hands back the status and the parsed body
 * whatever the status was.
 *
 * `medusaFetch` (the JS SDK's `client.fetch`) throws on every status from 300
 * up and keeps only the body's `message`, so a caller cannot tell a 409
 * `revision_conflict` from a 409 `preview_changed`, or read `current_revision`,
 * `missing` or `retry_after`. The member portal's contract
 * (docs/contracts/unified-portal-v1.md §2) is keyed by exactly those, so its
 * calls come through here.
 *
 * One request, one bearer: the caller passes the single token this request
 * is made with, or none. Nothing here reads a cookie, so nothing here can
 * pick the wrong session's token.
 *
 * Nothing here logs a header, a request body or a response body: they carry
 * tokens, passwords and members' private answers. A failure logs the path,
 * the method and the error's name.
 */

export type BackendAnswer = {
  /** The HTTP status, or 0 when no answer arrived (network failure, timeout, or the backend is not configured). */
  status: number
  /** The parsed JSON body, or null. */
  body: unknown
  /** The `Retry-After` header as whole seconds, or null. */
  retryAfter: number | null
}

export type BackendRequestInit = {
  method: "GET" | "PUT" | "POST" | "DELETE"
  /** The one token this request is made with. */
  bearer?: string | null
  body?: Record<string, unknown>
  idempotencyKey?: string
  /** How long to wait for an answer before giving up; `REQUEST_TIMEOUT_MS` unless given. */
  timeoutMs?: number
}

const NO_ANSWER: BackendAnswer = { status: 0, body: null, retryAfter: null }

/** A page render must not hang on a backend that does not answer: ten seconds, then "no answer". */
export const REQUEST_TIMEOUT_MS = 10_000

const wholeSeconds = (value: string | null): number | null =>
  value !== null && /^[0-9]{1,6}$/.test(value.trim()) ? Number(value.trim()) : null

export async function backendRequest(
  path: string,
  init: BackendRequestInit
): Promise<BackendAnswer> {
  const baseUrl =
    process.env.MEDUSA_BACKEND_URL || process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL || ""
  const publishableKey = process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY || ""
  if (!baseUrl || !publishableKey) {
    logger.error("[backend-request] MEDUSA_BACKEND_URL or the publishable key is not set", {
      path,
      method: init.method,
    })
    return NO_ANSWER
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "x-publishable-api-key": publishableKey,
  }
  if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`
  if (init.body !== undefined) headers["Content-Type"] = "application/json"
  if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey

  let response: Response
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      // Never cache an authenticated answer.
      cache: "no-store",
      signal: AbortSignal.timeout(init.timeoutMs ?? REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    logger.warn("[backend-request] no answer", {
      path,
      method: init.method,
      error: error instanceof Error ? error.name : "unknown",
    })
    return NO_ANSWER
  }

  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  return {
    status: response.status,
    body,
    retryAfter: wholeSeconds(response.headers.get("retry-after")),
  }
}

/** Medusa's auth routes answer `{ token }`; older builds answered the bare string. */
export function tokenFromAnswer(body: unknown): string | null {
  if (typeof body === "string") return body || null
  const token = (body as { token?: unknown } | null)?.token
  return typeof token === "string" && token ? token : null
}
