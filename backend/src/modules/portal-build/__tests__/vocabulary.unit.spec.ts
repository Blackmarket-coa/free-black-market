import { RESOURCE_KEYS } from "../../playbook/recommend-from-resources"
import { UI_FEATURE_KEYS } from "../../../shared/extension-keys"
import {
  AVAILABLE_VIA,
  CAPABILITIES,
  CAPABILITY_IDS,
  CAPABILITY_STATES,
  FEATURE_LABELS,
  FORBIDDEN_WORDING,
  GOAL_IDS,
  GOAL_LABELS,
  PORTAL_RESOURCE_KEYS,
  RESOURCE_LABELS,
  SELLING_GOAL_IDS,
  SELLING_WITH_IDS,
  SELLING_WITH_LABELS,
  TIME_IDS,
  TIME_LABELS,
  UNAVAILABLE_REASONS,
} from "../vocabulary"

/**
 * The portal vocabulary is a contract with the storefront
 * (docs/contracts/unified-portal-v1.md, "Vocabulary"): these lists are pinned
 * verbatim, so changing one is a visible contract change, not a drive-by.
 */
describe("portal vocabulary", () => {
  it("pins the goal ids the survey offers, and which of them mean selling", () => {
    expect(GOAL_IDS).toEqual(["get_needs_met", "grow_or_make", "offer_services", "trade_goods", "organize", "help_others"])
    expect(SELLING_GOAL_IDS).toEqual(["grow_or_make", "offer_services", "trade_goods"])
    expect(Object.keys(GOAL_LABELS)).toEqual([...GOAL_IDS])
  })

  it("uses the playbook module's thirteen resource keys, the list registration accepts, each with a label", () => {
    // The same array, not a copy that could drift (SD-151's ten-versus-thirteen).
    expect(PORTAL_RESOURCE_KEYS).toBe(RESOURCE_KEYS)
    expect(PORTAL_RESOURCE_KEYS).toHaveLength(13)
    expect(Object.keys(RESOURCE_LABELS).sort()).toEqual([...RESOURCE_KEYS].sort())
    expect(RESOURCE_LABELS.land).toBe("Kitchen, land or growing space")
  })

  it("pins the participation answers", () => {
    expect(TIME_IDS).toEqual(["little", "some", "lots", "unsure"])
    expect(SELLING_WITH_IDS).toEqual(["solo", "with_others"])
    expect(Object.keys(TIME_LABELS)).toEqual([...TIME_IDS])
    expect(Object.keys(SELLING_WITH_LABELS)).toEqual([...SELLING_WITH_IDS])
  })

  it("names every dashboard feature key in plain words", () => {
    expect(Object.keys(FEATURE_LABELS).sort()).toEqual([...UI_FEATURE_KEYS].sort())
    for (const label of Object.values(FEATURE_LABELS)) expect(label.trim()).not.toBe("")
  })

  it("pins the capability ids, and every one is free or owned: nothing to buy", () => {
    expect(CAPABILITY_IDS).toEqual([
      "market.browse",
      "exchanges.buying",
      "messages",
      "wishlist",
      "build",
      "stall.status",
      "stall.apply",
      "stall.application",
      "stall.open_tools",
      "stall.orders",
      "stall.listings",
      "deliveries.carry",
    ])
    expect(Object.keys(CAPABILITIES)).toEqual([...CAPABILITY_IDS])
    for (const [id, def] of Object.entries(CAPABILITIES)) {
      expect([id, def.acquisition]).toEqual([id, expect.stringMatching(/^(free|owned)$/)])
      // An action belongs to a destination that exists.
      if (def.kind === "action") expect(CAPABILITIES[def.of!]?.kind).toBe("destination")
      else expect(def.of).toBeUndefined()
    }
  })

  it("hides the tools R1 does not offer: no cottage food, nursery, farm, costing, quest, XP or node-operator capability", () => {
    expect(CAPABILITY_IDS.filter((id) => /cottage|nursery|farm|cost|quest|xp|karma|node|progress/i.test(id))).toEqual([])
  })

  it("pins the capability states, how an available one is reached, and why one is unavailable", () => {
    expect(CAPABILITY_STATES).toEqual(["available", "needs_step_up", "pending", "suggested", "unavailable"])
    expect(AVAILABLE_VIA).toEqual(["publishable_key", "customer", "seller_session", "deep_link"])
    expect(UNAVAILABLE_REASONS).toEqual([
      "flag_off",
      "not_linked",
      "store_suspended",
      "needs_support",
      "blocked_by_ledger",
      "no_password_login",
      "later",
    ])
  })

  it("has no purchase, upgrade, subscription, XP or social-form wording in any label", () => {
    const labels = [
      ...Object.values(GOAL_LABELS),
      ...Object.values(RESOURCE_LABELS),
      ...Object.values(TIME_LABELS),
      ...Object.values(SELLING_WITH_LABELS),
      ...Object.values(FEATURE_LABELS),
      ...Object.values(CAPABILITIES).map((c) => c.label),
    ]
    expect(labels.filter((label) => FORBIDDEN_WORDING.test(label))).toEqual([])
  })

  it("the wording check catches what it is for", () => {
    // The playbook recommenders' own reasons, which the survey cannot justify.
    for (const bad of [
      "You said solo and you decide — Stall keeps things simple.",
      "Cycle is the CSA shape: time-bounded shares, harvest scheduling, member subscriptions.",
      "Upgrade to unlock more tools",
      "Earn 50 XP",
      "Start your free trial",
      "Workshop is a worker co-op with sociocratic governance",
    ]) {
      expect([bad, FORBIDDEN_WORDING.test(bad)]).toEqual([bad, true])
    }
  })
})
