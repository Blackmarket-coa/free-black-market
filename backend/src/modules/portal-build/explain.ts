/**
 * Plain-language reasons for a build (contract, "Reasons").
 *
 * Written from the answers the member actually gave. The playbook
 * recommenders' own reason strings are not reused: they explain a pick with
 * "You said solo and you decide" and "member subscriptions", although the
 * resource survey asks neither (plan §1 item 8). So nothing here assumes how
 * many people a member works with or how they decide, nothing prompts a
 * purchase or an upgrade or uses subscription wording, and nothing mentions XP
 * or levels (owner's answers). `explain.unit.spec.ts` holds every reason for a
 * wide spread of answers to `FORBIDDEN_WORDING`.
 *
 * Each reason has a stable `code` and `params` for a storefront that
 * translates, and English `text` for one that does not. Pure and
 * deterministic: a fixed order, no clock, no randomness.
 */

import { PLAYBOOK_IDS, getRecipe } from "../playbook/recipes"
import type { PlaybookId } from "../playbook/recipes/types"
import type { PortalAnswers } from "./answers"
import type { PortalDecisionCore } from "./decide"
import {
  FEATURE_LABELS,
  GOAL_LABELS,
  RESOURCE_LABELS,
  type GoalId,
} from "./vocabulary"

export const PORTAL_REASON_CODES = [
  "no_answers",
  "main_goal",
  "selling_goal",
  "buyer_only",
  "resources_none",
  "resources_unsure",
  "resources_match",
  "chosen_playbook",
  "starting_tools",
  "selling_with_others",
  "deliveries_later",
] as const
export type PortalReasonCode = (typeof PORTAL_REASON_CODES)[number]

export type PortalReason = {
  code: PortalReasonCode
  params: Record<string, string | string[]>
  text: string
}

/** What the member came to do, as a sentence about them. */
const GOAL_SENTENCES: Record<GoalId, string> = {
  get_needs_met: "You want to get what you need from local sellers and neighbours.",
  grow_or_make: "You want to grow or make things.",
  offer_services: "You want to offer your skills or your time.",
  trade_goods: "You want to trade or sell goods.",
  organize: "You want to organize with other people.",
  help_others: "You want to help others in your community.",
}

const name = (id: PlaybookId): string => getRecipe(id).display_name

/**
 * "a", "a and b", "a, b and c". When an item has a comma of its own (the
 * `land` label, "Kitchen, land or growing space"), items are separated with
 * semicolons instead, so the list still reads as the items it holds.
 */
export function listInWords(items: readonly string[]): string {
  if (items.length <= 1) return items.join("")
  const separator = items.some((item) => item.includes(",")) ? "; " : ", "
  const last = items.length > 2 && separator === "; " ? "; and " : " and "
  return `${items.slice(0, -1).join(separator)}${last}${items[items.length - 1]}`
}

const lowerFirst = (s: string): string => (s ? s[0].toLowerCase() + s.slice(1) : s)

export function explain(answers: PortalAnswers, decision: PortalDecisionCore): PortalReason[] {
  const reasons: PortalReason[] = []
  const main = answers.goals?.main
  const selected = answers.resources?.selected ?? []

  if (!main && !(answers.goals?.others?.length)) {
    reasons.push({
      code: "no_answers",
      params: {},
      text: "You haven't said what you came to do yet, so your portal starts with the market and your orders.",
    })
  } else if (main) {
    reasons.push({
      code: "main_goal",
      params: { goal: main, goal_label: GOAL_LABELS[main] },
      text: GOAL_SENTENCES[main],
    })
  }

  const stall = decision.stall
  if (!stall) {
    if (main || answers.goals?.others?.length) {
      reasons.push({
        code: "buyer_only",
        params: {},
        text: "Your portal starts with the market, your orders and your messages. If you want to sell later, change your answers and your stall is added.",
      })
    }
  } else {
    reasons.push({
      code: "selling_goal",
      params: {},
      text: "Because you want to sell, your portal includes your stall. Opening one is an application that an organizer reviews; buying keeps working while you wait.",
    })

    const recommended = name(stall.recommended_playbook)
    if (selected.length === 0 && answers.resources?.unsure) {
      reasons.push({
        code: "resources_unsure",
        params: { playbook: stall.recommended_playbook },
        text: `You weren't sure yet what you have to work with, so ${recommended} is suggested as the simplest place to start. You can change it at any time.`,
      })
    } else if (selected.length === 0) {
      reasons.push({
        code: "resources_none",
        params: { playbook: stall.recommended_playbook },
        text: `You haven't listed anything you have to work with yet, so ${recommended} is suggested as the simplest place to start. You can change it at any time.`,
      })
    } else {
      const labels = selected.map((key) => lowerFirst(RESOURCE_LABELS[key]))
      reasons.push({
        code: "resources_match",
        params: { playbook: stall.recommended_playbook, resources: [...selected] },
        text: `You listed ${listInWords(labels)}. Of the ${PLAYBOOK_IDS.length} kinds of stall, ${recommended} makes the most of that.`,
      })
    }

    if (stall.overridden) {
      reasons.push({
        code: "chosen_playbook",
        params: { playbook: stall.playbook, recommended_playbook: stall.recommended_playbook },
        text: `You chose ${name(stall.playbook)} instead of the suggested ${recommended}.`,
      })
    }

    const tools = stall.feature_keys.map((key) => lowerFirst(FEATURE_LABELS[key]))
    const roleNames = stall.roles.map(name)
    reasons.push({
      code: "starting_tools",
      params: { roles: [...stall.roles], feature_keys: [...stall.feature_keys] },
      text:
        stall.roles.length > 1
          ? `You picked ${listInWords(roleNames)}, so once an organizer approves your stall, its vendor panel starts with the tools of all of them turned on: ${listInWords(tools)}.`
          : `Once an organizer approves your stall, its vendor panel starts with these ${roleNames[0]} tools turned on: ${listInWords(tools)}.`,
    })

    if (answers.participation?.selling_with === "with_others") {
      reasons.push({
        code: "selling_with_others",
        params: {},
        text: "You said you'll sell with other people. A stall can have more than one member, and you can invite them once it is open.",
      })
    }
  }

  if (decision.later.includes("deliveries.carry")) {
    reasons.push({
      code: "deliveries_later",
      params: { capability: "deliveries.carry" },
      text: "You have a way to move things. Carrying deliveries for others comes later; nothing is set up for it now.",
    })
  }

  return reasons
}
