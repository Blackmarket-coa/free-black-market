/**
 * A new idempotency key for one Accept of the survey (contract §10: 16 to
 * 128 of `[A-Za-z0-9_-]`): 32 hex characters from the platform's random
 * source, `crypto.getRandomValues`, which every browser has, on a secure
 * origin or not.
 *
 * Made in the browser, before the Accept is sent, so a retry of an attempt
 * that never answered (the server action itself unreachable) is still the
 * same request (lib/portal/survey.ts `acceptBuild`). Outside lib/portal,
 * which reads nothing but its arguments.
 */
export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}
