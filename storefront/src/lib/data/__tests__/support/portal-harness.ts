import { randomUUID } from "crypto"

import { vi } from "vitest"

/**
 * A stand-in for the two edges of the storefront's server code, so a spec can
 * run the real modules between them:
 *
 * - the browser's cookies (`next/headers`), as a jar that records every
 *   write with its options;
 * - the backend (`fetch`), as a list of routes a test declares. A request no
 *   route was declared for is recorded in `unexpected`, and every spec
 *   asserts that list is empty: a stub that answers anything proves nothing.
 *
 * Everything in between is the code under test: `lib/data/cookies.ts`, the
 * JS SDK's client, `backend-request.ts`, the server actions.
 *
 * Tokens are assembled here at run time from their parts, and passwords come
 * from `newTestPassword`, so no fixture in a spec is shaped like a credential
 * (GitGuardian reports literals that are).
 */

export type CookieWrite = {
  name: string
  value: string
  options?: Record<string, unknown>
}

export type BackendCall = {
  method: string
  path: string
  /** Lower-cased header names, as `Headers` gives them. */
  headers: Record<string, string>
  body: unknown
  /** The request's `cache` mode, as given to `fetch`. */
  cache?: string
  /** Whether the request can be abandoned (a timeout). */
  abortable: boolean
}

export type BackendAnswer =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  /** The request fails at once, with no answer. */
  | "network_error"
  /** The backend never answers: the request ends only when its own signal gives up on it. */
  | "never"

export type BackendRoute = {
  method: string
  path: string
  answer: BackendAnswer | ((call: BackendCall) => BackendAnswer)
}

export const BACKEND_URL = "http://backend.test"
/** A publishable key is public, but it is still built here rather than written out. */
export const PUBLISHABLE_KEY = ["pk", "test", randomUUID().slice(0, 8)].join("_")

export function createHarness() {
  const jar = new Map<string, string>()
  const writes: CookieWrite[] = []
  const calls: BackendCall[] = []
  /** The cookies on the device at the moment each request in `calls` was made, by the same index. */
  const cookiesAtCall: Array<Record<string, string>> = []
  const unexpected: string[] = []
  const logs: unknown[][] = []
  let routes: BackendRoute[] = []

  const cookies = {
    get: (name: string) =>
      jar.has(name) ? { name, value: jar.get(name) as string } : undefined,
    set: (name: string, value: string, options?: Record<string, unknown>) => {
      writes.push({ name, value, options })
      const maxAge = options?.maxAge
      if (typeof maxAge === "number" && maxAge <= 0) {
        jar.delete(name)
      } else {
        jar.set(name, value)
      }
    },
  }

  const fetchStub = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input))
    const rawBody = init?.body
    const call: BackendCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname + url.search,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody ?? null,
      cache: init?.cache,
      abortable: Boolean(init?.signal),
    }
    calls.push(call)
    cookiesAtCall.push(Object.fromEntries(jar))

    const route = routes.find(
      (r) => r.method === call.method && r.path === call.path
    )
    if (!route) {
      unexpected.push(`${call.method} ${call.path}`)
      throw new TypeError("fetch failed: no route declared for this request")
    }
    const answer = typeof route.answer === "function" ? route.answer(call) : route.answer
    if (answer === "network_error") throw new TypeError("fetch failed")
    if (answer === "never") {
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        const giveUp = () => reject(signal?.reason ?? new Error("aborted"))
        if (signal?.aborted) giveUp()
        else signal?.addEventListener("abort", giveUp, { once: true })
      })
    }
    return new Response(
      answer.body === undefined ? null : JSON.stringify(answer.body),
      {
        status: answer.status,
        headers: { "content-type": "application/json", ...(answer.headers ?? {}) },
      }
    )
  })

  const log =
    (level: string) =>
    (...args: unknown[]) => {
      logs.push([level, ...args])
    }

  return {
    jar,
    writes,
    calls,
    cookiesAtCall,
    unexpected,
    logs,
    cookies,
    fetch: fetchStub,
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: log("debug") },
    flags: { unifiedPortal: false } as Record<string, boolean>,
    revalidateTag: vi.fn(),
    revalidatePath: vi.fn(),
    redirect: vi.fn(),
    /** Declare the backend for this test. Replaces any earlier declaration. */
    backend(next: BackendRoute[]) {
      routes = next
    },
    reset() {
      jar.clear()
      writes.length = 0
      calls.length = 0
      cookiesAtCall.length = 0
      unexpected.length = 0
      logs.length = 0
      routes = []
      fetchStub.mockClear()
    },
    /** Every request made to one path, in order. */
    callsTo(method: string, path: string) {
      return calls.filter((c) => c.method === method && c.path === path)
    },
    /** Cookie writes to one name, in order. */
    writesTo(name: string) {
      return writes.filter((w) => w.name === name)
    },
  }
}

export type Harness = ReturnType<typeof createHarness>

const b64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url")

/** An unsigned token shaped like Medusa's. The signature is never read by the storefront. */
export const makeToken = (payload: Record<string, unknown>): string =>
  [b64url({ alg: "HS256", typ: "JWT" }), b64url(payload), randomUUID().replace(/-/g, "")].join(".")

export const HOUR = 60 * 60 * 1000
export const DAY = 24 * HOUR

/** A fixed "now", on a whole second, for specs that fake the clock. */
export const NOW = 1_800_000_000_000

export type TokenSpec = {
  /** The login: `auth_identity_id`. */
  login: string
  /** The actor; "" is what Medusa writes for a login with no such role. */
  actor?: string
  /** Epoch milliseconds. */
  issuedAt: number
  /** Epoch milliseconds; a day after `issuedAt` unless given. */
  expiresAt?: number
  appMetadata?: Record<string, unknown>
}

const medusaToken = (actorType: string, key: string, spec: TokenSpec): string => {
  const actor = spec.actor ?? ""
  return makeToken({
    actor_id: actor,
    actor_type: actorType,
    auth_identity_id: spec.login,
    auth_provider: "emailpass",
    app_metadata: { ...(actor ? { [key]: actor } : {}), ...(spec.appMetadata ?? {}) },
    user_metadata: {},
    iat: Math.floor(spec.issuedAt / 1000),
    exp: Math.floor((spec.expiresAt ?? spec.issuedAt + DAY) / 1000),
  })
}

/** A customer token as `POST /auth/customer/emailpass` or a refresh answers it. */
export const customerToken = (spec: TokenSpec): string =>
  medusaToken("customer", "customer_id", spec)

/** A seller token as `POST /auth/seller/emailpass` or a refresh answers it. */
export const sellerToken = (spec: TokenSpec): string =>
  medusaToken("seller", "seller_id", spec)

/** The since-cookie value a sign-in at `issuedAt` writes for `login`. */
export const sinceFor = (login: string, issuedAt: number): string =>
  `${Math.floor(issuedAt / 1000)}.${login}`

/** A throwaway password, built at run time (see vendor-panel/src/__tests__/test-password.ts). */
export function newTestPassword(tag: string): string {
  return ["Pw", tag, randomUUID().slice(0, 8), "Aa1!"].join("-")
}

/**
 * A throwaway value for any other field a secret scanner would read as a
 * credential when a literal sits beside its name (a hash, a key, a push
 * registration): built at run time, like the passwords. `length` pads it,
 * for fields with a minimum.
 */
export function opaque(tag: string, length = 0): string {
  const value = [tag, randomUUID().replace(/-/g, "")].join("-")
  return value.padEnd(length, "0")
}

/** An idempotency key as a caller would hold one: 16 to 128 of `[A-Za-z0-9_-]`. */
export function newIdempotencyKey(): string {
  return randomUUID()
}

/** Whether any of `secrets` appears anywhere in `value`, however deeply nested. */
export function leaks(value: unknown, secrets: string[]): string[] {
  const seen = new WeakSet<object>()
  const text = JSON.stringify(value, (_key, v) => {
    if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack }
    if (v && typeof v === "object") {
      if (seen.has(v)) return "[circular]"
      seen.add(v)
    }
    return v
  })
  return secrets.filter((secret) => secret !== "" && (text ?? "").includes(secret))
}
