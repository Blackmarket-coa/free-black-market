import type { ReactElement } from "react"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * "Open your stall" and "Open stall tools" (components/sections/Portal/
 * StallApplyForm.tsx, StallStepUpForm.tsx, StallPanel.tsx): what each
 * outcome shows, which field it marks, and that what the member types goes
 * to the data layer's function and nowhere else, the password included, and
 * is emptied from the page once sent.
 *
 * No DOM. The views are rendered from an outcome; the forms are called as
 * the functions they are, with React's hooks stood in for, and submitted
 * with a stand-in for the form element.
 */
const h = await vi.hoisted(async () => {
  ;(globalThis as { React?: unknown }).React = await import("react")
  return {
    hooks: "real" as "real" | "stood-in",
    outcomes: [] as unknown[],
    transitions: [] as Array<Promise<unknown>>,
    refresh: vi.fn(),
    applyToSell: vi.fn(),
    openStallTools: vi.fn(),
    sellerLogout: vi.fn(),
  }
})

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useState: (initial: unknown) =>
      h.hooks === "real" ? actual.useState(initial) : [initial, (next: unknown) => h.outcomes.push(next)],
    useTransition: () =>
      h.hooks === "real"
        ? actual.useTransition()
        : [false, (callback: () => unknown) => h.transitions.push(Promise.resolve(callback()))],
  }
})
vi.mock("next/navigation", () => ({ useParams: () => ({ locale: "us" }), useRouter: () => ({ refresh: h.refresh, push: vi.fn() }) }))
vi.mock("@/lib/data/portal", () => ({ applyToSell: h.applyToSell, openStallTools: h.openStallTools }))
vi.mock("@/lib/data/vendor-auth", () => ({ sellerLogout: h.sellerLogout }))

import { StallApplyForm, StallApplyFormView } from "@/components/sections/Portal/StallApplyForm"
import { StallPanel } from "@/components/sections/Portal/StallPanel"
import { StallStepUpForm, StallStepUpFormView } from "@/components/sections/Portal/StallStepUpForm"
import { applyOutcome, stepUpOutcome, type StallFormOutcome } from "@/lib/portal/stall-outcome"
import { resolvePortal } from "@/lib/portal/capabilities"
import { readPortalBuild, readPortalContext } from "@/lib/portal/types"
import { appliedBuildBody, buildBody, buyerDecisionBody, shopperContextBody } from "@/lib/portal/__tests__/fixtures"
import { newTestPassword, opaque } from "@/lib/data/__tests__/support/portal-harness"
import { attributeValues, elementWith, elements, textOf } from "./support/html"

/** The opening tag of the element with this test id. */
const openingTag = (html: string, testId: string) => {
  const at = html.indexOf(` data-testid="${testId}"`)
  if (at === -1) return ""
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1)
}

/** The inputs marked invalid, by test id. */
const invalidFields = (html: string) =>
  attributeValues(html, "data-testid").filter((id) => {
    const tag = openingTag(html, id)
    return tag.startsWith("<input") && tag.includes('aria-invalid="true"')
  })

const applyView = (outcome: StallFormOutcome | null, pending = false) =>
  renderToStaticMarkup(<StallApplyFormView outcome={outcome} pending={pending} memberName="Ada Lovelace" onSubmit={() => {}} />)

/** A stand-in for the submitted form: its fields by name, as `form.elements.namedItem` gives them. */
function formWith(values: Record<string, string>) {
  const fields = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { value }]))
  return {
    fields,
    event: {
      preventDefault: vi.fn(),
      currentTarget: { elements: { namedItem: (name: string) => fields[name] ?? null } },
    },
  }
}

beforeEach(() => {
  h.hooks = "real"
  h.outcomes.length = 0
  h.transitions.length = 0
  vi.clearAllMocks()
})

describe("the application form, for each outcome", () => {
  it("before any attempt: the three fields, the member's own name to start with, and nothing marked", () => {
    const html = applyView(null)
    expect(attributeValues(html, "name")).toEqual(["store_name", "member_name", "password"])
    expect(html).toContain('value="Ada Lovelace"')
    expect(invalidFields(html)).toEqual([])
    expect(html).not.toContain("stall-outcome")
  })

  it("the route's own refusal of the stall name marks the stall name, and only it", () => {
    const html = applyView(applyOutcome({ ok: false, reason: "refused", message: "A stall name needs at least one letter.", field: "storeName" }))
    expect(invalidFields(html)).toEqual(["store-name"])
    expect(textOf(elementWith(html, "data-testid", "store-name-error") ?? "")).toBe("Use at least one letter (A to Z) or digit in the name.")
  })

  it("any other refusal, a 400 that may be the route failing included, marks no field", () => {
    for (const message of ["We couldn't file your application just now. Try again in a moment.", "The store name \"Ada\" gives the web address \"ada\", which another store already uses."]) {
      const html = applyView(applyOutcome({ ok: false, reason: "refused", message }))
      expect(invalidFields(html)).toEqual([])
      expect(html).not.toContain("store-name-error")
      expect(textOf(elementWith(html, "data-testid", "stall-outcome") ?? "")).toBe(message)
    }
  })

  it("a wrong password marks the password, and only it", () => {
    const html = applyView(applyOutcome({ ok: false, reason: "wrong_password", message: "That password is not right." }))
    expect(invalidFields(html)).toEqual(["stall-password"])
  })

  it("the sign-in limit says how long to wait", () => {
    const html = applyView(applyOutcome({ ok: false, reason: "rate_limited", message: "Too many sign-in attempts just now. Wait a minute and try again.", retryAfterSeconds: 30 }))
    expect(textOf(elementWith(html, "data-testid", "stall-outcome") ?? "")).toBe(
      "Too many sign-in attempts just now. Wait a minute and try again. You can try again in about 30 seconds."
    )
  })

  it("an outdated build leads to the build; an ended session to signing in", () => {
    expect(attributeValues(applyView(applyOutcome({ ok: false, reason: "build_outdated", message: "Outdated." })), "href")).toEqual(["/us/user/build"])
    expect(attributeValues(applyView(applyOutcome({ ok: false, reason: "signed_out", message: "Ended." })), "href")).toEqual(["/us/user"])
  })

  it("while it is being sent, the button takes no second press", () => {
    const button = elementWith(applyView(null, true), "data-testid", "apply-submit") ?? ""
    expect(button).toContain('disabled=""')
    expect(button).toContain('aria-busy="true"')
  })
})

describe("the step-up form, for each outcome", () => {
  const stepUpView = (outcome: StallFormOutcome | null) =>
    renderToStaticMarkup(<StallStepUpFormView outcome={outcome} pending={false} onSubmit={() => {}} />)

  it("asks for the password alone", () => {
    expect(attributeValues(stepUpView(null), "name")).toEqual(["password"])
  })

  it("another account's seller session is offered its sign-out", () => {
    const html = stepUpView(stepUpOutcome({ ok: false, reason: "other_seller_session", message: "Another vendor account is signed in on this device. Sign that account out first." }))
    expect(html).toContain('data-testid="sign-out-other-seller"')
  })

  it("a wrong password marks it", () => {
    expect(invalidFields(stepUpView(stepUpOutcome({ ok: false, reason: "wrong_password", message: "That password is not right." })))).toEqual(["step-up-password"])
  })
})

describe("what the forms do with what the member types", () => {
  let fetchSpy: ReturnType<typeof vi.fn>
  let storage: { setItem: ReturnType<typeof vi.fn> }
  let logs: Array<ReturnType<typeof vi.spyOn>>
  beforeEach(() => {
    h.hooks = "stood-in"
    fetchSpy = vi.fn()
    storage = { setItem: vi.fn() }
    vi.stubGlobal("fetch", fetchSpy)
    vi.stubGlobal("localStorage", storage)
    vi.stubGlobal("sessionStorage", storage)
    logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")]
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    for (const log of logs) log.mockRestore()
  })

  /** Nothing typed went anywhere but the data layer's function. */
  const nowhereElse = (typed: string[]) => {
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
    const logged = JSON.stringify(logs.map((log) => log.mock.calls))
    const shown = JSON.stringify(h.outcomes)
    for (const value of typed) {
      expect(logged.includes(value)).toBe(false)
      expect(shown.includes(value)).toBe(false)
    }
    // A refresh carries nothing: the page is read again from the server.
    for (const call of h.refresh.mock.calls) expect(call).toEqual([])
  }

  const submit = (component: () => unknown, values: Record<string, string> | ReturnType<typeof formWith>) => {
    const tree = component() as ReactElement
    const form = elements(tree).find((element) => element.type === StallApplyFormView || element.type === StallStepUpFormView)
    const prepared = "event" in values ? (values as ReturnType<typeof formWith>) : formWith(values as Record<string, string>)
    ;(form?.props as { onSubmit: (e: unknown) => void }).onSubmit(prepared.event)
    return prepared
  }

  it("applying sends the three fields to applyToSell as typed, empties the password at once, and shows the outcome", async () => {
    const password = newTestPassword("apply")
    const storeName = `Ada's Garden ${opaque("s").slice(0, 8)}`
    let passwordWhenSent: string | undefined
    const prepared = formWith({ store_name: storeName, member_name: "Ada Lovelace", password })
    h.applyToSell.mockImplementation(async () => {
      passwordWhenSent = prepared.fields.password.value
      return { ok: true, created: true, message: "Application received; an organizer reviews new stalls." }
    })

    const { fields, event } = submit(() => StallApplyForm({ memberName: "Ada Lovelace" }), prepared)
    await Promise.all(h.transitions)

    expect(event.preventDefault).toHaveBeenCalled()
    expect(h.applyToSell).toHaveBeenCalledTimes(1)
    expect(h.applyToSell).toHaveBeenCalledWith({ storeName, memberName: "Ada Lovelace", password })
    expect(passwordWhenSent).toBe("")
    expect(fields.store_name.value).toBe(storeName)
    expect(h.outcomes).toEqual([applyOutcome({ ok: true, created: true, message: "Application received; an organizer reviews new stalls." })])
    expect(h.refresh).toHaveBeenCalledTimes(1)
    nowhereElse([storeName, password])
  })

  it("a refusal shows its outcome and leaves the page as it is", async () => {
    const password = newTestPassword("apply")
    h.applyToSell.mockResolvedValue({ ok: false, reason: "wrong_password", message: "That password is not right." })
    const { fields } = submit(() => StallApplyForm({ memberName: "" }), { store_name: "Ada's Garden", member_name: "Ada", password })
    await Promise.all(h.transitions)
    expect(fields.password.value).toBe("")
    expect(h.outcomes).toEqual([{ tone: "error", text: "That password is not right.", invalid: "password" }])
    expect(h.refresh).not.toHaveBeenCalled()
    nowhereElse([password])
  })

  it("a server action that could not be reached says so, and nothing is known to have been filed", async () => {
    h.applyToSell.mockRejectedValue(new Error("Failed to fetch"))
    submit(() => StallApplyForm({ memberName: "" }), { store_name: "Ada's Garden", member_name: "Ada", password: newTestPassword("apply") })
    await Promise.all(h.transitions)
    expect(h.outcomes).toEqual([{ tone: "error", text: "We couldn't reach the server just now. Try again in a moment." }])
  })

  it("opening stall tools sends the password alone to openStallTools, empties it, and shows the page afresh", async () => {
    const password = newTestPassword("step-up")
    h.openStallTools.mockResolvedValue({ ok: true, alreadyOpen: false })
    const { fields } = submit(() => StallStepUpForm(), { password })
    await Promise.all(h.transitions)
    expect(h.openStallTools).toHaveBeenCalledWith({ password })
    expect(fields.password.value).toBe("")
    expect(h.outcomes).toEqual([{ tone: "success", text: "Your stall's tools are open on this device.", refresh: true }])
    expect(h.refresh).toHaveBeenCalledTimes(1)
    nowhereElse([password])
  })
})

describe("the stall page's panel: what an application would carry", () => {
  const panel = (build: unknown, buildFailed = false) =>
    renderToStaticMarkup(
      <StallPanel
        portal={resolvePortal({
          context: readPortalContext(shopperContextBody())!,
          applied: readPortalBuild(build)?.applied?.decision ?? null,
          sellerSession: "none",
          flags: { unifiedPortal: true },
        })}
        contextNotice={null}
        build={buildFailed ? null : readPortalBuild(build)}
        buildFailed={buildFailed}
        memberName="Ada Lovelace"
      />
    )

  it("an applied selling build: its kind of stall", () => {
    expect(textOf(elementWith(panel(appliedBuildBody()), "data-testid", "filing-summary") ?? "")).toBe(
      "Your application carries your build: a Harvest stall."
    )
  })

  it("no build, or a buyer's: a general Stall, and the build a link away", () => {
    for (const body of [buildBody(), appliedBuildBody({ applied: { version: 1, applied_at: null, draft_revision: 1, answers: {}, decision: buyerDecisionBody() } })]) {
      const html = panel(body)
      expect(textOf(html)).toContain("Your build isn't about selling yet, so your application starts as a general Stall.")
      expect(attributeValues(html, "href")).toContain("/us/user/build")
    }
  })

  it("a build that could not be read: says so, and still offers the form", () => {
    const html = panel(buildBody(), true)
    expect(textOf(html)).toContain("We couldn't load your build just now")
    expect(html).toContain('data-testid="stall-apply-form"')
  })
})
