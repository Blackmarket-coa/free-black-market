import { randomUUID } from "crypto"

/**
 * A throwaway password for a test, built at run time.
 *
 * GitGuardian's pull-request check reports a string or template literal
 * written as a password value as a "Generic Password" incident, in spec files
 * too, so test code calls this instead. The backend's twin is
 * `backend/integration-tests/http/helpers/test-password.ts`.
 */
export function newTestPassword(tag: string): string {
  return ["Pw", tag, randomUUID().slice(0, 8), "Aa1!"].join("-")
}
