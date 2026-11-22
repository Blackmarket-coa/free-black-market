/**
 * The survey's draft answers: the one JSON shape `portal_build.draft_answers`
 * and `portal_build_version.answers` may hold (contract, "Draft answers").
 *
 * Strict on purpose (plan §8 B1 risks: "the JSON column turning into a
 * free-form store"): unknown keys are refused at every level, every array is
 * capped and may not repeat an entry, and every id comes from the vocabulary.
 * Every field is optional, because each survey step saves the draft and a
 * member may stop anywhere; `missingForApply` says what apply still needs.
 *
 * `parsePortalAnswers` returns the answers in canonical form (arrays in
 * vocabulary order, the display name trimmed), so the same answers given in a
 * different order are stored, decided and fingerprinted identically.
 *
 * Its errors name the field and the rule, never the value: answers are the
 * member's private draft and must not reach a log (plan §5, "Logs never
 * contain answers").
 */

import { z } from "zod"
import { MedusaError } from "@medusajs/framework/utils"
import { PLAYBOOK_IDS } from "../playbook/recipes"
import type { PlaybookId } from "../playbook/recipes/types"
import {
  GOAL_IDS,
  PORTAL_RESOURCE_KEYS,
  SELLING_WITH_IDS,
  TIME_IDS,
  type GoalId,
  type PortalResourceKey,
  type SellingWithId,
  type TimeId,
} from "./vocabulary"

/** The version of this shape, stored beside it (`schema_version`). */
export const PORTAL_ANSWERS_SCHEMA_VERSION = 1

/** Longest display ("character") name, in characters after trimming. */
export const DISPLAY_NAME_MAX = 40

const PLAYBOOK_ID_TUPLE = PLAYBOOK_IDS as [PlaybookId, ...PlaybookId[]]

const uniqueArray = <T extends string>(item: z.ZodType<T>, max: number) =>
  z
    .array(item)
    .max(max)
    .refine((values) => new Set(values).size === values.length, { message: "must not repeat an entry" })

/**
 * Whether text holds a C0 or C1 control character or a Unicode line or
 * paragraph separator: a display name is one line of text someone else may
 * see. Compared by code point rather than with a regex character class, which
 * the lint's no-control-regex refuses.
 */
function hasControlCharacter(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true
  }
  return false
}

export const portalAnswersSchema = z.strictObject({
  goals: z
    .strictObject({
      main: z.enum(GOAL_IDS).optional(),
      others: uniqueArray(z.enum(GOAL_IDS), GOAL_IDS.length - 1).optional(),
    })
    .refine((g) => !g.main || !(g.others ?? []).includes(g.main), {
      message: "others must not repeat the main goal",
      path: ["others"],
    })
    .optional(),
  resources: z
    .strictObject({
      selected: uniqueArray(z.enum(PORTAL_RESOURCE_KEYS), PORTAL_RESOURCE_KEYS.length).optional(),
      /** "Not sure yet": valid with or without a selection. */
      unsure: z.boolean().optional(),
    })
    .optional(),
  participation: z
    .strictObject({
      time: z.enum(TIME_IDS).optional(),
      selling_with: z.enum(SELLING_WITH_IDS).optional(),
    })
    .optional(),
  /**
   * The member's own choice of stall type, over the recommendation. Kept even
   * while no selling goal is chosen (the draft keeps everything entered);
   * the decision reads it only when one is.
   */
  stall: z
    .strictObject({
      playbook: z.enum(PLAYBOOK_ID_TUPLE),
      roles: uniqueArray(z.enum(PLAYBOOK_ID_TUPLE), PLAYBOOK_IDS.length).optional(),
    })
    .optional(),
  display_name: z
    .string()
    .max(DISPLAY_NAME_MAX * 4)
    .refine((s) => !hasControlCharacter(s), { message: "must be one line of text" })
    .refine((s) => [...s.trim()].length <= DISPLAY_NAME_MAX, {
      message: `must be at most ${DISPLAY_NAME_MAX} characters`,
    })
    .optional(),
})

export type PortalAnswersInput = z.input<typeof portalAnswersSchema>

/** Canonical answers: what is stored and what `decide` reads. */
export type PortalAnswers = {
  goals?: { main?: GoalId; others?: GoalId[] }
  resources?: { selected?: PortalResourceKey[]; unsure?: boolean }
  participation?: { time?: TimeId; selling_with?: SellingWithId }
  stall?: { playbook: PlaybookId; roles?: PlaybookId[] }
  display_name?: string
}

const inOrder = <T extends string>(order: readonly T[], values: readonly T[]): T[] =>
  order.filter((v) => values.includes(v))

function canonical(parsed: z.output<typeof portalAnswersSchema>): PortalAnswers {
  const out: PortalAnswers = {}
  if (parsed.goals) {
    const goals: NonNullable<PortalAnswers["goals"]> = {}
    if (parsed.goals.main) goals.main = parsed.goals.main
    if (parsed.goals.others) goals.others = inOrder(GOAL_IDS, parsed.goals.others)
    out.goals = goals
  }
  if (parsed.resources) {
    const resources: NonNullable<PortalAnswers["resources"]> = {}
    if (parsed.resources.selected) resources.selected = inOrder(PORTAL_RESOURCE_KEYS, parsed.resources.selected)
    if (parsed.resources.unsure !== undefined) resources.unsure = parsed.resources.unsure
    out.resources = resources
  }
  if (parsed.participation) {
    const participation: NonNullable<PortalAnswers["participation"]> = {}
    if (parsed.participation.time) participation.time = parsed.participation.time
    if (parsed.participation.selling_with) participation.selling_with = parsed.participation.selling_with
    out.participation = participation
  }
  if (parsed.stall) {
    const stall: NonNullable<PortalAnswers["stall"]> = { playbook: parsed.stall.playbook }
    if (parsed.stall.roles) stall.roles = inOrder(PLAYBOOK_IDS, parsed.stall.roles)
    out.stall = stall
  }
  if (parsed.display_name !== undefined) {
    const trimmed = parsed.display_name.trim()
    if (trimmed) out.display_name = trimmed
  }
  return out
}

export type ParsedAnswers = { ok: true; answers: PortalAnswers } | { ok: false; issues: string[] }

/**
 * Validate and canonicalise draft answers. `issues` name a field path and the
 * rule broken, never the value given.
 */
export function safeParsePortalAnswers(input: unknown): ParsedAnswers {
  const result = portalAnswersSchema.safeParse(input)
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((issue) => {
        const where = issue.path.length ? issue.path.join(".") : "answers"
        return `${where}: ${describeIssue(issue)}`
      }),
    }
  }
  return { ok: true, answers: canonical(result.data) }
}

/** As `safeParsePortalAnswers`, throwing Medusa's 400 `invalid_data` on a refusal. */
export function parsePortalAnswers(input: unknown): PortalAnswers {
  const parsed = safeParsePortalAnswers(input)
  if (!parsed.ok) {
    throw new MedusaError(MedusaError.Types.INVALID_DATA, `Invalid portal answers: ${parsed.issues.join("; ")}`)
  }
  return parsed.answers
}

// zod's own messages quote the received value for some issue codes
// ("Invalid option: expected one of ... received 'x'" in some versions, and
// unrecognized keys by name). A key name the client invented is not a member's
// answer, but the rule is enough to act on, so every message is ours.
function describeIssue(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return `must be ${issue.expected}`
    case "invalid_value":
      return "is not one of the allowed values"
    case "unrecognized_keys":
      return "has a field this contract does not define"
    case "too_big":
      return issue.origin === "array" ? `holds at most ${String(issue.maximum)} entries` : "is too long"
    case "too_small":
      return "is too short"
    case "custom":
      return issue.message
    default:
      return "is not valid"
  }
}

/** The answers apply still needs before it will save a version. */
export function missingForApply(answers: PortalAnswers): string[] {
  const missing: string[] = []
  if (!answers.goals?.main) missing.push("goals.main")
  return missing
}
