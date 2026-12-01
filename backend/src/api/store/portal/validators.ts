import { z } from "zod"
import { safeParsePortalAnswers, type PortalAnswers } from "../../../modules/portal-build/answers"
import { IDEMPOTENCY_KEY_PATTERN } from "../../../modules/portal-build/service"

/**
 * Request validation for the portal's build routes
 * (docs/contracts/unified-portal-v1.md §5, §10).
 *
 * Strict envelopes: an unknown field is a 400, as in the answers themselves.
 * The answers go through the module's own schema (`answers.ts`), whose
 * refusals name a field and a rule and never the value. The envelope's own
 * refusals are written here the same way, so nothing a member typed reaches a
 * response or a log through a validation message.
 */

const WHOLE = (min: number) => z.number().int().min(min).max(Number.MAX_SAFE_INTEGER)

const saveDraftEnvelope = z.strictObject({
  base_revision: WHOLE(0),
  answers: z.unknown(),
})

const applyEnvelope = z.strictObject({
  revision: WHOLE(1),
  preview_digest: z.string().regex(/^[0-9a-f]{64}$/),
})

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string }

function describe(issue: z.core.$ZodIssue): string {
  const where = issue.path.length ? issue.path.join(".") : "body"
  switch (issue.code) {
    case "invalid_type":
      // zod 4 reports a missing required field as expected "nonoptional".
      return issue.expected === "nonoptional" ? `${where}: is required` : `${where}: must be ${issue.expected}`
    case "unrecognized_keys":
      return `${where}: has a field this contract does not define`
    case "too_small":
      return `${where}: is too small`
    case "too_big":
      return `${where}: is too large`
    case "invalid_format":
      return `${where}: is not in the expected format`
    default:
      return `${where}: is not valid`
  }
}

/** `PUT /store/portal/build`: `{ base_revision, answers }`, answers canonicalised. */
export function parseSaveDraftBody(body: unknown): Parsed<{ base_revision: number; answers: PortalAnswers }> {
  const envelope = saveDraftEnvelope.safeParse(body)
  if (!envelope.success) {
    return { ok: false, message: envelope.error.issues.map(describe).join("; ") }
  }
  const answers = safeParsePortalAnswers(envelope.data.answers)
  if (!answers.ok) {
    return { ok: false, message: answers.issues.map((issue) => `answers.${issue}`).join("; ") }
  }
  return { ok: true, value: { base_revision: envelope.data.base_revision, answers: answers.answers } }
}

/** `POST /store/portal/build/apply`: `{ revision, preview_digest }`. */
export function parseApplyBody(body: unknown): Parsed<{ revision: number; preview_digest: string }> {
  const envelope = applyEnvelope.safeParse(body)
  if (!envelope.success) {
    return { ok: false, message: envelope.error.issues.map(describe).join("; ") }
  }
  return { ok: true, value: envelope.data }
}

/**
 * The required `Idempotency-Key` header: 16 to 128 of `[A-Za-z0-9_-]`, one
 * value. A repeated header reaches Express joined with ", ", which the
 * pattern refuses.
 */
export function readIdempotencyKey(headers: Record<string, unknown> | undefined): Parsed<string> {
  const raw = headers?.["idempotency-key"]
  const value = Array.isArray(raw) ? raw.join(", ") : raw
  if (typeof value !== "string" || !value) {
    return { ok: false, message: "The Idempotency-Key header is required." }
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(value)) {
    return { ok: false, message: "The Idempotency-Key header must be 16 to 128 letters, digits, '-' or '_'." }
  }
  return { ok: true, value }
}
