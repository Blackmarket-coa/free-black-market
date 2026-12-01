import { missingForApply, salvagePortalAnswers, type PortalAnswers } from "../../../modules/portal-build/answers"
import { decide, decisionDigest, type PortalDecision } from "../../../modules/portal-build/decide"
import type PortalBuildModuleService from "../../../modules/portal-build/service"
import type { PortalBuildRow, PortalBuildVersionRow } from "../../../modules/portal-build/service"

/**
 * The `build` body every build route answers with
 * (docs/contracts/unified-portal-v1.md §4). Not a route: Medusa's RoutesLoader
 * registers only `route.ts` files.
 *
 * - `draft`: the stored draft at its revision (0 and `{}` with no row), read
 *   through `salvagePortalAnswers`: canonical, with any value the vocabulary
 *   no longer has dropped and its path listed in `dropped` (never the value),
 *   which is also how apply reads it.
 * - `preview`: computed now from that draft, for every draft, an empty one
 *   included; `digest` is what apply must be sent back.
 * - `applied`: the stored snapshots of the version last applied, never
 *   recomputed, so a later change to `decide.ts` never rewrites what a member
 *   applied.
 */
export type PortalBuildBody = {
  scope: "member"
  draft: { revision: number; answers: PortalAnswers; dropped: string[]; updated_at: string | null }
  preview: { digest: string; apply_ready: boolean; missing: string[]; decision: PortalDecision }
  applied: null | {
    version: number
    applied_at: string | null
    draft_revision: number
    answers: PortalAnswers
    decision: PortalDecision
  }
}

const iso = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === "string" && value) return new Date(value).toISOString()
  return null
}

export function portalBuildBody(build: PortalBuildRow | null, applied: PortalBuildVersionRow | null): PortalBuildBody {
  const { answers, dropped } = build ? salvagePortalAnswers(build.draft_answers) : { answers: {}, dropped: [] }
  const decision = decide(answers)
  const missing = missingForApply(answers)
  return {
    scope: decision.scope,
    draft: { revision: build?.draft_revision ?? 0, answers, dropped, updated_at: iso(build?.updated_at) },
    preview: { digest: decisionDigest(decision), apply_ready: missing.length === 0, missing, decision },
    applied: applied
      ? {
          version: applied.version,
          applied_at: iso(applied.created_at),
          draft_revision: applied.draft_revision,
          answers: applied.answers,
          decision: applied.decision,
        }
      : null,
  }
}

/** The body for a build row the caller already holds (a save's result): its applied version read by number. */
export async function portalBuildBodyFor(
  service: PortalBuildModuleService,
  customerId: string,
  build: PortalBuildRow
): Promise<PortalBuildBody> {
  if (build.applied_version === null || build.applied_version === undefined) return portalBuildBody(build, null)
  const [applied] = (await service.listPortalBuildVersions({
    customer_id: customerId,
    version: build.applied_version,
  })) as unknown as PortalBuildVersionRow[]
  return portalBuildBody(build, applied ?? null)
}
