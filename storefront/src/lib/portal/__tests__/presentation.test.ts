import { describe, expect, it } from "vitest"

import { BUYER_DESTINATIONS } from "../capabilities"
import {
  DESTINATION_BLURBS,
  DESTINATION_HREFS,
  UNAVAILABLE_SENTENCES,
  appliedDroppedSentence,
  destinationsWithoutContext,
  draftDroppedSentence,
  formatDay,
  missingSentence,
  waitSentence,
} from "../presentation"
import { CAPABILITIES, FORBIDDEN_WORDING, UNAVAILABLE_REASONS, type CapabilityId } from "../survey-vocabulary"

/**
 * The portal pages' words and links (lib/portal/presentation.ts): what each
 * reason says, where each destination goes, and what `/user` can still list
 * when the portal's context could not be read.
 */

describe("destinationsWithoutContext: what /user lists when the context could not be read", () => {
  it("with no build applied, the buyer build's five, in its order", () => {
    expect(destinationsWithoutContext(null)).toEqual([...BUYER_DESTINATIONS])
  })

  it("keeps the applied build's order and leaves the stall out: nothing about it can be said without the context", () => {
    const destinations: CapabilityId[] = ["stall.status", "wishlist", "market.browse", "exchanges.buying", "messages", "build"]
    expect(destinationsWithoutContext({ destinations })).toEqual([
      "wishlist",
      "market.browse",
      "exchanges.buying",
      "messages",
      "build",
    ])
  })

  it("buying, messages and the rest are listed even if a build somehow left them out", () => {
    expect(destinationsWithoutContext({ destinations: ["build", "build", "stall.status"] })).toEqual([
      "build",
      "market.browse",
      "exchanges.buying",
      "messages",
      "wishlist",
    ])
  })

  it("never lists something that is not a destination", () => {
    const listed = destinationsWithoutContext({ destinations: ["stall.apply", "deliveries.carry", "messages"] })
    expect(listed.every((id) => CAPABILITIES[id].kind === "destination")).toBe(true)
    expect(listed[0]).toBe("messages")
  })
})

describe("where each destination goes", () => {
  it("every destination the vocabulary has is linked, and nothing else", () => {
    const destinations = Object.entries(CAPABILITIES)
      .filter(([, definition]) => definition.kind === "destination")
      .map(([id]) => id)
    expect(Object.keys(DESTINATION_HREFS).sort()).toEqual(destinations.sort())
    expect(Object.keys(DESTINATION_BLURBS).sort()).toEqual(destinations.sort())
  })

  it("buying, messages and the wishlist go to today's pages", () => {
    expect(DESTINATION_HREFS["exchanges.buying"]).toBe("/user/orders")
    expect(DESTINATION_HREFS.messages).toBe("/user/messages")
    expect(DESTINATION_HREFS.wishlist).toBe("/user/wishlist")
    expect(DESTINATION_HREFS.build).toBe("/user/build")
    expect(DESTINATION_HREFS["stall.status"]).toBe("/user/stall")
  })
})

describe("sentences", () => {
  it("every unavailable reason has one", () => {
    expect(Object.keys(UNAVAILABLE_SENTENCES).sort()).toEqual([...UNAVAILABLE_REASONS].sort())
  })

  it("an applied build that reads whole says nothing; one that lost a part says which, and what to do", () => {
    expect(appliedDroppedSentence([])).toBeNull()
    expect(appliedDroppedSentence(["stall"])).toBe(
      "Part of your build is no longer offered, so it was left out: the kind of stall you chose. Open your build and accept it again to bring it up to date."
    )
    expect(appliedDroppedSentence(["stall.roles", "stall.feature_keys", "later"])).toBe(
      "Part of your build is no longer offered, so it was left out: some of your stall's roles, some of your stall's starting tools and something your build had for later. Open your build and accept it again to bring it up to date."
    )
    // A path this storefront has no words for still says something true.
    expect(appliedDroppedSentence(["something.new"])).toContain("left out: something it named.")
  })

  it("a draft that lost answers says which, never their values", () => {
    expect(draftDroppedSentence([])).toBeNull()
    expect(draftDroppedSentence(["resources.selected", "stall.playbook"])).toBe(
      "Some of your saved answers no longer apply and were left out: some of the resources you chose and the kind of stall you chose. Check this step and save again."
    )
  })

  it("a wait is rounded up, so waiting as long as it says is enough", () => {
    expect(waitSentence(1)).toBe("You can try again in about 1 second.")
    expect(waitSentence(44.2)).toBe("You can try again in about 45 seconds.")
    expect(waitSentence(89)).toBe("You can try again in about 89 seconds.")
    expect(waitSentence(90)).toBe("You can try again in about 2 minutes.")
    expect(waitSentence(3600)).toBe("You can try again in about 60 minutes.")
    expect(waitSentence(undefined)).toBe("Wait a minute, then try again.")
    expect(waitSentence(0)).toBe("Wait a minute, then try again.")
    expect(waitSentence(Number.NaN)).toBe("Wait a minute, then try again.")
  })

  it("a missing answer is named by its step", () => {
    expect(missingSentence("goals.main")).toBe("Your direction: choose your main goal.")
    expect(missingSentence("goals.unknown")).toBe("One of your answers still needs to be given.")
  })

  it("a day is the same wherever it is rendered, and nothing when there is no date", () => {
    expect(formatDay("2026-11-20T23:59:59.000Z")).toBe("Nov 20, 2026")
    expect(formatDay(null)).toBeNull()
    expect(formatDay("not a date")).toBeNull()
  })

  it("no sentence prompts a purchase or an upgrade, or mentions XP or levels", () => {
    const sentences = [
      ...Object.values(UNAVAILABLE_SENTENCES),
      ...Object.values(DESTINATION_BLURBS),
      appliedDroppedSentence(["destinations", "later", "stall", "stall.alternatives", "stall.roles", "stall.feature_keys", "stall.filing"]),
      draftDroppedSentence(["goals", "resources", "participation", "stall", "display_name"]),
      waitSentence(30),
      waitSentence(600),
      missingSentence("goals.main"),
    ]
    for (const sentence of sentences) {
      expect({ sentence, forbidden: FORBIDDEN_WORDING.test(sentence ?? "") }).toEqual({ sentence, forbidden: false })
    }
  })
})
