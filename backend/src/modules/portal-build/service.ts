import type { Context } from "@medusajs/framework/types"
import {
  InjectTransactionManager,
  MedusaContext,
  MedusaError,
  MedusaService,
  generateEntityId,
} from "@medusajs/framework/utils"
import PortalBuild from "./models/portal-build"
import PortalBuildVersion from "./models/portal-build-version"
import {
  PORTAL_ANSWERS_SCHEMA_VERSION,
  missingForApply,
  parsePortalAnswers,
  type PortalAnswers,
} from "./answers"
import { applyFingerprint, decide, decisionDigest, type PortalDecision } from "./decide"

type SqlManager = {
  execute(sql: string, params: unknown[], method: "all"): Promise<unknown[]>
}

export type PortalBuildRow = {
  id: string
  customer_id: string
  schema_version: number
  draft_revision: number
  draft_answers: PortalAnswers
  applied_version: number | null
  created_at: Date
  updated_at: Date
}

export type PortalBuildVersionRow = {
  id: string
  customer_id: string
  version: number
  idempotency_key: string
  request_fingerprint: string
  draft_revision: number
  schema_version: number
  answers: PortalAnswers
  decision: PortalDecision
  created_at: Date
}

export type SaveDraftResult =
  | { ok: true; build: PortalBuildRow }
  | { ok: false; reason: "revision_conflict"; current_revision: number }

export type ApplyDraftResult =
  | { ok: true; version: PortalBuildVersionRow; replayed: boolean }
  | { ok: false; reason: "revision_conflict"; current_revision: number }
  | { ok: false; reason: "idempotency_key_reused" }
  | { ok: false; reason: "draft_incomplete"; missing: string[] }
  | { ok: false; reason: "preview_changed"; preview_digest: string }

/** The `Idempotency-Key` an apply must carry (contract, "Apply"). */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/

const BUILD_COLUMNS = `"id", "customer_id", "schema_version", "draft_revision", "draft_answers", "applied_version", "created_at", "updated_at"`
const VERSION_COLUMNS = `"id", "customer_id", "version", "idempotency_key", "request_fingerprint", "draft_revision", "schema_version", "answers", "decision", "created_at"`

const invalid = (message: string) => new MedusaError(MedusaError.Types.INVALID_DATA, message)

function assertCustomerId(customerId: unknown): asserts customerId is string {
  // A build belongs to a customer: the token's actor on a customer route. A
  // member, seller or user id here is a caller's mistake, refused rather than
  // given a build.
  if (typeof customerId !== "string" || !/^cus_[A-Za-z0-9]+$/.test(customerId)) {
    throw invalid("A portal build belongs to a customer id (cus_…).")
  }
}

function assertRevision(value: unknown, min: number, field: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw invalid(`${field} must be a whole number of at least ${min}.`)
  }
}

/** A stand-in for a generated write this service does not allow. */
function refusing(method: string, instead?: string) {
  return async (..._args: unknown[]): Promise<never> => {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      `portal-build: ${method} is not allowed${instead ? `; use ${instead}` : ""}. Build versions are immutable and drafts move only by revision.`
    )
  }
}

/** Raised inside the apply transaction to roll it back with an answer. */
class ApplyRefused extends Error {
  constructor(readonly result: Exclude<ApplyDraftResult, { ok: true }>) {
    super(`portal build apply refused: ${result.reason}`)
  }
}

/**
 * A database error without its message. MikroORM formats every query with its
 * values written inline (`Platform.formatQuery`) and its driver errors quote
 * that query, so a failed draft write carries the member's answers in its
 * message, and Medusa's error handler logs an error's message. Measured: the
 * first integration run with a broken index logged a member's display name
 * this way. The Postgres code is kept. A MedusaError passes through: Medusa's
 * own mapping of a constraint violation (`dbErrorMapper`) names only key
 * columns, and none of this module's keys holds an answer.
 */
function withoutValues(operation: string, error: unknown): unknown {
  if (error instanceof MedusaError || error instanceof ApplyRefused) return error
  const code = (error as { code?: unknown } | null)?.code
  return new MedusaError(
    MedusaError.Types.DB_ERROR,
    `portal-build: ${operation} failed in the database${typeof code === "string" ? ` (${code})` : ""}.`
  )
}

/**
 * The portal build module's service: the member's private survey draft, and
 * the immutable build versions apply writes (docs/contracts/unified-portal-v1.md).
 *
 * The rules live here rather than in the routes, the layer that can reliably
 * refuse to write (CLAUDE.md rule 3's reasoning):
 *
 * - a draft moves only by `saveDraft`, which names the revision it was made
 *   from and is refused when the row has moved on;
 * - a version is written only by `applyDraft`, which recomputes the decision
 *   from the stored draft, refuses a digest that does not match it, and makes
 *   one `Idempotency-Key` either replay its first apply or be refused;
 * - every generated create, update, soft delete and restore is refused, and
 *   so is deleting a version: versions are immutable, and the customer erasure
 *   removes both tables by SQL (`lib/customer-erasure.ts`).
 *
 * Answers are never logged, and no error this service raises quotes one: a
 * database error leaves `saveDraft` and `applyDraft` without its message
 * (`withoutValues`).
 */
class PortalBuildModuleService extends MedusaService({
  PortalBuild,
  PortalBuildVersion,
}) {
  /** The member's build row and the version it last applied, if any. */
  async retrieveForCustomer(
    customerId: string
  ): Promise<{ build: PortalBuildRow | null; applied: PortalBuildVersionRow | null }> {
    assertCustomerId(customerId)
    const [build] = (await this.listPortalBuilds({ customer_id: customerId })) as unknown as PortalBuildRow[]
    if (!build) return { build: null, applied: null }
    if (build.applied_version === null || build.applied_version === undefined) {
      return { build, applied: null }
    }
    const [applied] = (await this.listPortalBuildVersions({
      customer_id: customerId,
      version: build.applied_version,
    })) as unknown as PortalBuildVersionRow[]
    return { build, applied: applied ?? null }
  }

  /**
   * Replace the member's draft answers, if the draft is still at
   * `base_revision` (0 when the member has none yet). One statement, so two
   * saves from the same revision cannot both win.
   */
  async saveDraft(
    customerId: string,
    input: { base_revision: number; answers: unknown }
  ): Promise<SaveDraftResult> {
    assertCustomerId(customerId)
    assertRevision(input?.base_revision, 0, "base_revision")
    const answers = parsePortalAnswers(input.answers)
    let saved: PortalBuildRow | null
    try {
      saved = await this.writeDraftInTransaction_(customerId, input.base_revision, answers)
    } catch (error) {
      throw withoutValues("saveDraft", error)
    }
    if (saved) return { ok: true, build: saved }
    return { ok: false, reason: "revision_conflict", current_revision: await this.currentRevision_(customerId) }
  }

  /**
   * Apply the draft at `revision` as the member's next build version.
   *
   * In order, under a lock on the member's build row:
   * 1. a version already written with this key is returned (`replayed`) when
   *    the request's fingerprint matches, and refused when it does not, before
   *    anything else is compared: a replay after the draft moved on still
   *    answers with its first result;
   * 2. the draft must still be at `revision`;
   * 3. the stored draft must say what apply needs (`missingForApply`);
   * 4. `preview_digest` must be the digest of the decision recomputed now from
   *    that draft, so what is saved is exactly what the member was shown;
   * 5. the version is the member's highest so far plus one.
   *
   * The unique indexes on (customer, key) and (customer, version) are the
   * backstop for a writer outside this lock. The insert is `ON CONFLICT DO
   * NOTHING`, so Postgres waits for a concurrent insert of the same key or
   * number and, once it commits, inserts nothing; the key is then read again
   * in the same transaction. Not a caught 23505: Medusa's transaction wrapper
   * rewrites a unique violation into an `invalid_data` sentence
   * (`@medusajs/utils` `dbErrorMapper`), and the transaction would be aborted.
   */
  async applyDraft(
    customerId: string,
    input: { revision: number; preview_digest: string; idempotency_key: string }
  ): Promise<ApplyDraftResult> {
    assertCustomerId(customerId)
    assertRevision(input?.revision, 1, "revision")
    if (typeof input.preview_digest !== "string" || !DIGEST_PATTERN.test(input.preview_digest)) {
      throw invalid("preview_digest must be a lowercase hex SHA-256.")
    }
    if (typeof input.idempotency_key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(input.idempotency_key)) {
      throw invalid("The idempotency key must be 16 to 128 letters, digits, '-' or '_'.")
    }
    const fingerprint = applyFingerprint({ revision: input.revision, preview_digest: input.preview_digest })

    try {
      return await this.applyInTransaction_(customerId, input, fingerprint)
    } catch (error) {
      if (error instanceof ApplyRefused) return error.result
      throw withoutValues("applyDraft", error)
    }
  }

  // ---- generated writes this service refuses ------------------------------
  //
  // MedusaService types its generated CRUD as instance properties, so these
  // are properties too (a method here is TS2425). Each shadows the generated
  // one on every instance. `deletePortalBuilds` stays: a hard delete of a
  // member's draft is what the erasure does anyway, and leaves no row whose
  // revision or uniqueness a later save could trip on.

  createPortalBuilds = refusing("createPortalBuilds", "saveDraft")
  updatePortalBuilds = refusing("updatePortalBuilds", "saveDraft")
  softDeletePortalBuilds = refusing("softDeletePortalBuilds")
  restorePortalBuilds = refusing("restorePortalBuilds")
  createPortalBuildVersions = refusing("createPortalBuildVersions", "applyDraft")
  updatePortalBuildVersions = refusing("updatePortalBuildVersions")
  softDeletePortalBuildVersions = refusing("softDeletePortalBuildVersions")
  restorePortalBuildVersions = refusing("restorePortalBuildVersions")
  deletePortalBuildVersions = refusing("deletePortalBuildVersions")

  // ---- internals ------------------------------------------------------------

  @InjectTransactionManager()
  protected async writeDraftInTransaction_(
    customerId: string,
    baseRevision: number,
    answers: PortalAnswers,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<PortalBuildRow | null> {
    const manager = sharedContext.transactionManager as SqlManager
    const json = JSON.stringify(answers)
    const rows =
      baseRevision === 0
        ? await manager.execute(
            `INSERT INTO "portal_build" ("id", "customer_id", "schema_version", "draft_revision", "draft_answers")
             VALUES (?, ?, ?, 1, CAST(? AS jsonb))
             ON CONFLICT ("customer_id") WHERE "deleted_at" IS NULL DO NOTHING
             RETURNING ${BUILD_COLUMNS}`,
            [generateEntityId(undefined, "pbld"), customerId, PORTAL_ANSWERS_SCHEMA_VERSION, json],
            "all"
          )
        : await manager.execute(
            `UPDATE "portal_build"
                SET "draft_answers" = CAST(? AS jsonb),
                    "schema_version" = ?,
                    "draft_revision" = "draft_revision" + 1,
                    "updated_at" = now()
              WHERE "customer_id" = ? AND "draft_revision" = ? AND "deleted_at" IS NULL
          RETURNING ${BUILD_COLUMNS}`,
            [json, PORTAL_ANSWERS_SCHEMA_VERSION, customerId, baseRevision],
            "all"
          )
    return (rows?.[0] as PortalBuildRow | undefined) ?? null
  }

  @InjectTransactionManager()
  protected async applyInTransaction_(
    customerId: string,
    input: { revision: number; preview_digest: string; idempotency_key: string },
    fingerprint: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<ApplyDraftResult> {
    const manager = sharedContext.transactionManager as SqlManager

    const [build] = (await manager.execute(
      `SELECT ${BUILD_COLUMNS} FROM "portal_build"
        WHERE "customer_id" = ? AND "deleted_at" IS NULL
        FOR UPDATE`,
      [customerId],
      "all"
    )) as PortalBuildRow[]

    const byKey = async (): Promise<PortalBuildVersionRow | undefined> =>
      (
        (await manager.execute(
          `SELECT ${VERSION_COLUMNS} FROM "portal_build_version"
            WHERE "customer_id" = ? AND "idempotency_key" = ? AND "deleted_at" IS NULL`,
          [customerId, input.idempotency_key],
          "all"
        )) as PortalBuildVersionRow[]
      )[0]
    const replayOrRefuse = (existing: PortalBuildVersionRow): ApplyDraftResult => {
      if (existing.request_fingerprint === fingerprint) return { ok: true, version: existing, replayed: true }
      throw new ApplyRefused({ ok: false, reason: "idempotency_key_reused" })
    }

    const existing = await byKey()
    if (existing) return replayOrRefuse(existing)

    if (!build || build.draft_revision !== input.revision) {
      throw new ApplyRefused({
        ok: false,
        reason: "revision_conflict",
        current_revision: build?.draft_revision ?? 0,
      })
    }

    // Re-read through the schema: what is stored is what saveDraft accepted,
    // and anything else is refused rather than snapshotted.
    const answers = parsePortalAnswers(build.draft_answers)
    const missing = missingForApply(answers)
    if (missing.length) throw new ApplyRefused({ ok: false, reason: "draft_incomplete", missing })

    const decision = decide(answers)
    const digest = decisionDigest(decision)
    if (digest !== input.preview_digest) {
      throw new ApplyRefused({ ok: false, reason: "preview_changed", preview_digest: digest })
    }

    // Every row counts, soft-deleted ones too, so a number is never reused.
    const [{ next }] = (await manager.execute(
      `SELECT COALESCE(MAX("version"), 0) + 1 AS "next" FROM "portal_build_version" WHERE "customer_id" = ?`,
      [customerId],
      "all"
    )) as Array<{ next: number | string }>
    const version = Number(next)

    const [written] = (await manager.execute(
      `INSERT INTO "portal_build_version"
         ("id", "customer_id", "version", "idempotency_key", "request_fingerprint", "draft_revision", "schema_version", "answers", "decision")
       VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS jsonb), CAST(? AS jsonb))
       ON CONFLICT DO NOTHING
       RETURNING ${VERSION_COLUMNS}`,
      [
        generateEntityId(undefined, "pbv"),
        customerId,
        version,
        input.idempotency_key,
        fingerprint,
        input.revision,
        PORTAL_ANSWERS_SCHEMA_VERSION,
        JSON.stringify(answers),
        JSON.stringify(decision),
      ],
      "all"
    )) as PortalBuildVersionRow[]
    if (!written) {
      // Another writer committed this key, or this number, while the insert
      // waited on the unique index. Read committed: the key is visible now.
      const taken = await byKey()
      if (taken) return replayOrRefuse(taken)
      throw new ApplyRefused({ ok: false, reason: "revision_conflict", current_revision: build.draft_revision })
    }

    await manager.execute(
      `UPDATE "portal_build" SET "applied_version" = ?, "updated_at" = now() WHERE "id" = ?`,
      [version, build.id],
      "all"
    )

    return { ok: true, version: written, replayed: false }
  }

  @InjectTransactionManager()
  protected async currentRevision_(
    customerId: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<number> {
    const manager = sharedContext.transactionManager as SqlManager
    const [row] = (await manager.execute(
      `SELECT "draft_revision" FROM "portal_build" WHERE "customer_id" = ? AND "deleted_at" IS NULL`,
      [customerId],
      "all"
    )) as Array<{ draft_revision: number }>
    return row?.draft_revision ?? 0
  }
}

export default PortalBuildModuleService
