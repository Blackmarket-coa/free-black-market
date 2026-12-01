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
 * And that neither form can be sent by the browser itself: both are React
 * form actions, which React serves with `action="javascript:throw ..."`, so
 * a submit before the page's JavaScript has run (or with it off) is never a
 * GET with the password in the URL (measured in review before the fix).
 *
 * No DOM. The views are rendered from their state; the forms are called as
 * the functions they are, with React's hooks stood in for, and their action
 * is called with a FormData as React calls it.
 */
const h = await vi.hoisted(async () => {
  ;(globalThis as { React?: unknown }).React = await import("react")
  return {
    hooks: "real" as "real" | "stood-in",
    /** The state the stood-in useActionState hands the component. */
    state: undefined as unknown,
    /** Every state an action returned. */
    outcomes: [] as unknown[],
    transitions: [] as Array<Promise<unknown>>,
    effects: [] as Array<{ run: () => void; deps: unknown }>,
    refs: [] as Array<{ current: { focus: ReturnType<typeof vi.fn> } }>,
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
    useActionState: (action: (state: unknown, formData: FormData) => Promise<unknown>, initial: unknown) => {
      if (h.hooks === "real") return actual.useActionState(action as never, initial as never)
      const current = h.state === undefined ? initial : h.state
      return [
        current,
        (formData: FormData) => {
          h.transitions.push(action(current, formData).then((next) => h.outcomes.push(next)))
        },
        false,
      ]
    },
    useEffect: (run: () => void, deps: unknown) => (h.hooks === "real" ? actual.useEffect(run, deps as never) : h.effects.push({ run, deps })),
    useRef: (initial: unknown) => {
      if (h.hooks === "real") return actual.useRef(initial)
      const ref = { current: { focus: vi.fn() } }
      h.refs.push(ref)
      return ref
    },
    useTransition: () =>
      h.hooks === "real"
        ? actual.useTransition()
        : [false, (callback: () => unknown) => h.transitions.push(Promise.resolve(callback()))],
  }
})
vi.mock("next/navigation", () => ({ useParams: () => ({ locale: "us" }), useRouter: () => ({ refresh: h.refresh, push: vi.fn() }) }))
vi.mock("@/lib/data/portal", () => ({ applyToSell: h.applyToSell, openStallTools: h.openStallTools }))
vi.mock("@/lib/data/vendor-auth", () => ({ sellerLogout: h.sellerLogout }))

import { StallApplyForm, StallApplyFormView, type ApplyFormState } from "@/components/sections/Portal/StallApplyForm"
import { StallPanel } from "@/components/sections/Portal/StallPanel"
import { StallStepUpForm, StallStepUpFormView } from "@/components/sections/Portal/StallStepUpForm"
import { applyOutcome, focusTargetFor, stepUpOutcome, type StallFormOutcome } from "@/lib/portal/stall-outcome"
import { resolvePortal } from "@/lib/portal/capabilities"
import { readPortalBuild, readPortalContext } from "@/lib/portal/types"
import { appliedBuildBody, buildBody, buyerDecisionBody, shopperContextBody } from "@/lib/portal/__tests__/fixtures"
import { newTestPassword, opaque } from "@/lib/data/__tests__/support/portal-harness"
import { attributeValues, elementWith, elements, textOf } from "./support/html"

/**
 * The tags the throwaway passwords are made with, kept off the lines that
 * name a password: a secret scanner read the helper called with a quoted,
 * hyphenated tag beside a password field as a hard-coded credential
 * (GitGuardian on PR #927).
 */
const FORM_TAG = { apply: "apply", stepUp: "stepup" } as const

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

const noAction = () => {}
const applyState = (outcome: StallFormOutcome | null, storeName = ""): ApplyFormState => ({ outcome, storeName, memberName: "Ada Lovelace" })
const applyView = (outcome: StallFormOutcome | null, pending = false, storeName = "") =>
  renderToStaticMarkup(<StallApplyFormView state={applyState(outcome, storeName)} pending={pending} action={noAction} />)
const stepUpView = (outcome: StallFormOutcome | null) =>
  renderToStaticMarkup(<StallStepUpFormView outcome={outcome} pending={false} action={noAction} />)

/** What a submitted form hands its action. */
function formData(values: Record<string, string>): FormData {
  const data = new FormData()
  for (const [name, value] of Object.entries(values)) data.set(name, value)
  return data
}

beforeEach(() => {
  h.hooks = "real"
  h.state = undefined
  h.outcomes.length = 0
  h.transitions.length = 0
  h.effects.length = 0
  h.refs.length = 0
  vi.clearAllMocks()
})

describe("neither form can be sent by the browser itself, so a password never reaches a URL", () => {
  it.each([
    ["the application form", () => applyView(null), "stall-apply-form", "stall-password"],
    ["the step-up form", () => stepUpView(null), "stall-step-up-form", "step-up-password"],
  ])("%s is a React form action: served with nowhere to send it, and no method", (_label, render, formId, passwordId) => {
    const html = render()
    const form = openingTag(html, formId)
    // React serves a function action as a javascript: URL that throws, which
    // the browser will not follow: a submit before hydration is held for
    // React to replay, and with JavaScript off it goes nowhere.
    expect(attributeValues(form, "action")[0]).toMatch(/^javascript:throw /)
    expect(form).not.toContain(" method=")
    // The password field is one a browser and a password manager treat as one.
    const password = openingTag(html, passwordId)
    expect(attributeValues(password, "type")).toEqual(["password"])
    expect(attributeValues(password, "autoComplete")).toEqual(["current-password"])
    expect(attributeValues(password, "name")).toEqual(["password"])
    expect(password).not.toContain(" value=")
  })

  it.each([
    ["the application form", () => StallApplyForm({ memberName: "Ada" }), StallApplyFormView],
    ["the step-up form", () => StallStepUpForm(), StallStepUpFormView],
  ] as const)("%s hands its view a function to submit to, not an address", (_label, component, view) => {
    h.hooks = "stood-in"
    const tree = component() as ReactElement
    const rendered = elements(tree).find((element) => element.type === view)
    expect(typeof (rendered?.props as { action?: unknown }).action).toBe("function")
  })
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
    // The error is the field's description, for a screen reader.
    expect(attributeValues(openingTag(html, "store-name"), "aria-describedby")).toEqual(["store-name-error"])
    expect(html).toContain(' id="store-name-error"')
  })

  it("the names typed are kept for the next attempt; the password never is", () => {
    const html = applyView(applyOutcome({ ok: false, reason: "wrong_password", message: "That password is not right." }), false, "Ada's Garden")
    expect(attributeValues(openingTag(html, "store-name"), "value")).toEqual(["Ada&#x27;s Garden"])
    expect(openingTag(html, "stall-password")).not.toContain(" value=")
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
    expect(attributeValues(openingTag(html, "stall-password"), "aria-describedby")).toEqual(["stall-apply-outcome"])
    expect(html).toContain(' id="stall-apply-outcome"')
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
  it("asks for the password alone", () => {
    expect(attributeValues(stepUpView(null), "name")).toEqual(["password"])
  })

  it("another account's seller session is offered its sign-out", () => {
    const html = stepUpView(stepUpOutcome({ ok: false, reason: "other_seller_session", message: "Another vendor account is signed in on this device. Sign that account out first." }))
    expect(html).toContain('data-testid="sign-out-other-seller"')
  })

  it("a wrong password marks it", () => {
    const html = stepUpView(stepUpOutcome({ ok: false, reason: "wrong_password", message: "That password is not right." }))
    expect(invalidFields(html)).toEqual(["step-up-password"])
    expect(attributeValues(openingTag(html, "step-up-password"), "aria-describedby")).toEqual(["stall-step-up-outcome"])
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

  /** Submit the form as React does: its action, called with what was typed. */
  const submit = (component: () => unknown, values: Record<string, string>) => {
    const tree = component() as ReactElement
    const view = elements(tree).find((element) => element.type === StallApplyFormView || element.type === StallStepUpFormView)
    ;(view?.props as { action: (data: FormData) => void }).action(formData(values))
  }

  it("applying sends the three fields to applyToSell as typed, and keeps only the names and the outcome", async () => {
    const password = newTestPassword(FORM_TAG.apply)
    const storeName = `Ada's Garden ${opaque("s").slice(0, 8)}`
    h.applyToSell.mockResolvedValue({ ok: true, created: true, message: "Application received; an organizer reviews new stalls." })

    submit(() => StallApplyForm({ memberName: "Ada Lovelace" }), { store_name: storeName, member_name: "Ada Lovelace", password })
    await Promise.all(h.transitions)

    expect(h.applyToSell).toHaveBeenCalledTimes(1)
    expect(h.applyToSell).toHaveBeenCalledWith({ storeName, memberName: "Ada Lovelace", password })
    expect(h.outcomes).toEqual([
      {
        outcome: applyOutcome({ ok: true, created: true, message: "Application received; an organizer reviews new stalls." }),
        storeName,
        memberName: "Ada Lovelace",
      },
    ])
    expect(h.refresh).toHaveBeenCalledTimes(1)
    nowhereElse([password])
  })

  it("a refusal shows its outcome and leaves the page as it is", async () => {
    const password = newTestPassword(FORM_TAG.apply)
    h.applyToSell.mockResolvedValue({ ok: false, reason: "wrong_password", message: "That password is not right." })
    submit(() => StallApplyForm({ memberName: "" }), { store_name: "Ada's Garden", member_name: "Ada", password })
    await Promise.all(h.transitions)
    expect(h.outcomes).toEqual([
      { outcome: { tone: "error", text: "That password is not right.", invalid: "password" }, storeName: "Ada's Garden", memberName: "Ada" },
    ])
    expect(h.refresh).not.toHaveBeenCalled()
    nowhereElse([password])
  })

  it("a server action that could not be reached says so, and nothing is known to have been filed", async () => {
    h.applyToSell.mockRejectedValue(new Error("Failed to fetch"))
    submit(() => StallApplyForm({ memberName: "" }), { store_name: "Ada's Garden", member_name: "Ada", password: newTestPassword(FORM_TAG.apply) })
    await Promise.all(h.transitions)
    expect((h.outcomes[0] as ApplyFormState).outcome).toEqual({ tone: "error", text: "We couldn't reach the server just now. Try again in a moment." })
  })

  it("opening stall tools sends the password alone to openStallTools, and shows the page afresh", async () => {
    const password = newTestPassword(FORM_TAG.stepUp)
    h.openStallTools.mockResolvedValue({ ok: true, alreadyOpen: false })
    submit(() => StallStepUpForm(), { password })
    await Promise.all(h.transitions)
    expect(h.openStallTools).toHaveBeenCalledWith({ password })
    expect(h.outcomes).toEqual([{ tone: "success", text: "Your stall's tools are open on this device.", refresh: true }])
    expect(h.refresh).toHaveBeenCalledTimes(1)
    nowhereElse([password])
  })

  it("an opening of stall tools whose action could not be reached says so, rather than failing the page", async () => {
    h.openStallTools.mockRejectedValue(new Error("Failed to fetch"))
    submit(() => StallStepUpForm(), { password: newTestPassword(FORM_TAG.stepUp) })
    await Promise.all(h.transitions)
    expect(h.outcomes).toEqual([{ tone: "error", text: "We couldn't reach the server just now. Try again in a moment." }])
    expect(h.refresh).not.toHaveBeenCalled()
  })
})

describe("where focus goes after an attempt", () => {
  it("to the field to look at again, else the notice, and nowhere after a success", () => {
    expect(focusTargetFor(null)).toBeNull()
    expect(focusTargetFor(applyOutcome({ ok: false, reason: "wrong_password", message: "x" }))).toBe("password")
    expect(focusTargetFor(applyOutcome({ ok: false, reason: "refused", message: "x", field: "storeName" }))).toBe("storeName")
    expect(focusTargetFor(applyOutcome({ ok: false, reason: "needs_support", message: "x" }))).toBe("notice")
    // An outcome that is not known is not a success either: its notice says what to do.
    expect(focusTargetFor(applyOutcome({ ok: false, reason: "unconfirmed", message: "x" }))).toBe("notice")
    expect(focusTargetFor(applyOutcome({ ok: true, created: true, message: "x" }))).toBeNull()
  })

  /** Render the form with this state, run its one effect, and say which of its refs was focused. */
  const focusedAfter = (component: () => unknown, state: unknown, names: string[]) => {
    h.hooks = "stood-in"
    h.state = state
    component()
    expect(h.effects).toHaveLength(1)
    h.effects[0].run()
    return names.filter((_name, index) => h.refs[index].current.focus.mock.calls.length > 0)
  }

  it.each([
    ["a wrong password: the password", applyOutcome({ ok: false, reason: "wrong_password", message: "x" }), ["password"]],
    ["the stall name refused: the stall name", applyOutcome({ ok: false, reason: "refused", message: "x", field: "storeName" }), ["storeName"]],
    ["anything else that failed: the notice", applyOutcome({ ok: false, reason: "unavailable", message: "x" }), ["notice"]],
    ["a success: nothing", applyOutcome({ ok: true, created: true, message: "x" }), []],
  ] as const)("the application form after %s", (_label, outcome, focused) => {
    expect(focusedAfter(() => StallApplyForm({ memberName: "" }), applyState(outcome), ["storeName", "password", "notice"])).toEqual(focused)
    expect(h.effects[0].deps).toEqual([outcome])
  })

  it.each([
    ["a wrong password: the password", stepUpOutcome({ ok: false, reason: "wrong_password", message: "x" }), ["password"]],
    ["another account's session: the notice", stepUpOutcome({ ok: false, reason: "other_seller_session", message: "x" }), ["notice"]],
  ] as const)("the step-up form after %s", (_label, outcome, focused) => {
    expect(focusedAfter(() => StallStepUpForm(), outcome, ["password", "notice"])).toEqual(focused)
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

  it("the context could not be read: the notice, and the panel's own way to the orders", () => {
    const html = renderToStaticMarkup(
      <StallPanel portal={null} contextNotice="We couldn't load this part of your account just now." build={null} buildFailed memberName="Ada" />
    )
    const panelHtml = elementWith(html, "data-testid", "stall-panel") ?? ""
    expect(textOf(elementWith(panelHtml, "data-testid", "context-notice") ?? "")).toBe("We couldn't load this part of your account just now.")
    expect(attributeValues(panelHtml, "href")).toEqual(["/us/user/stall", "/us/user/orders"])
    expect(panelHtml).not.toContain("stall-apply-form")
  })

  it("a build that could not be read: says so, and still offers the form", () => {
    const html = panel(buildBody(), true)
    expect(textOf(html)).toContain("We couldn't load your build just now")
    expect(html).toContain('data-testid="stall-apply-form"')
  })
})
