import type { ReactElement } from "react"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The survey (components/sections/Portal/PortalSurvey.tsx): what each step
 * shows from its state (`SurveyView`), and what the component does with the
 * member's choices (`PortalSurvey`): each goes to the data layer's two
 * functions and nowhere else.
 *
 * No DOM. `SurveyView` is rendered from a state; `PortalSurvey` is called as
 * the function it is, with React's state and transition hooks stood in for,
 * and its handlers are called as the buttons would call them.
 */
const h = await vi.hoisted(async () => {
  ;(globalThis as { React?: unknown }).React = await import("react")
  return {
    state: null as unknown,
    dispatched: [] as unknown[],
    transitions: [] as Array<Promise<unknown>>,
    savePortalDraft: vi.fn(),
    applyPortalBuild: vi.fn(),
    hooks: "real" as "real" | "stood-in",
    effects: [] as Array<{ run: () => void; deps: unknown }>,
    refs: [] as Array<{ current: unknown }>,
  }
})

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useReducer: (reducer: unknown, arg: unknown, init: (arg: unknown) => unknown) =>
      h.hooks === "real"
        ? (actual.useReducer as (...args: unknown[]) => unknown)(reducer, arg, init)
        : [h.state ?? init(arg), (action: unknown) => h.dispatched.push(action)],
    useTransition: () =>
      h.hooks === "real"
        ? actual.useTransition()
        : [false, (callback: () => unknown) => h.transitions.push(Promise.resolve(callback()))],
    useEffect: (run: () => void, deps: unknown) => (h.hooks === "real" ? actual.useEffect(run, deps as never) : h.effects.push({ run, deps })),
    useRef: (initial: unknown) => {
      if (h.hooks === "real") return actual.useRef(initial)
      const ref = { current: initial }
      h.refs.push(ref)
      return ref
    },
  }
})
vi.mock("next/navigation", () => ({ useParams: () => ({ locale: "us" }), useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock("@/lib/data/portal", () => ({ savePortalDraft: h.savePortalDraft, applyPortalBuild: h.applyPortalBuild }))

import { PortalSurvey, SurveyView, type SurveyViewProps } from "@/components/sections/Portal/PortalSurvey"
import { initialSurveyState, surveyReducer, type SurveyAction, type SurveyState } from "@/lib/portal/survey"
import { FORBIDDEN_WORDING } from "@/lib/portal/survey-vocabulary"
import { readPortalBuild, type PortalAnswers, type PortalBuild } from "@/lib/portal/types"
import { DIGEST, appliedBuildBody, buildBody, buyerDecisionBody } from "@/lib/portal/__tests__/fixtures"
import { newIdempotencyKey, opaque } from "@/lib/data/__tests__/support/portal-harness"
import { attributeValues, elementWith, textOf } from "./support/html"

const read = (body: unknown): PortalBuild => {
  const build = readPortalBuild(body)
  if (!build) throw new Error("fixture is not a build")
  return build
}
const buildAt = (revision: number, answers: PortalAnswers, over: Record<string, unknown> = {}) => {
  const body = buildBody(over)
  return read({ ...body, draft: { ...body.draft, revision, answers } })
}

const apply = (state: SurveyState, ...actions: SurveyAction[]) => actions.reduce(surveyReducer, state)

const noop = () => {}
const view = (state: SurveyState, over: Partial<SurveyViewProps> = {}) =>
  renderToStaticMarkup(
    <SurveyView
      state={state}
      busy={false}
      dispatch={noop}
      onNext={noop}
      onBack={noop}
      onChoosePlaybook={noop}
      onAccept={noop}
      {...over}
    />
  )

const checked = (html: string, testId: string) => (elementWith(html, "data-testid", testId) ?? "").includes('checked=""')
const disabled = (html: string, testId: string) => {
  const button = elementWith(html, "data-testid", testId) ?? ""
  return button.slice(0, button.indexOf(">")).includes('disabled=""')
}

beforeEach(() => {
  h.hooks = "real"
  h.state = null
  h.dispatched.length = 0
  h.transitions.length = 0
  h.effects.length = 0
  h.refs.length = 0
  vi.clearAllMocks()
})

describe("each step, from its state", () => {
  const fresh = () => initialSurveyState(buildAt(0, {}))

  it("a new member starts at their direction, and cannot go on without a main goal", () => {
    const html = view(fresh())
    expect(attributeValues(html, "data-step")).toEqual(["direction"])
    expect(textOf(elementWith(html, "data-testid", "survey-progress") ?? "")).toBe("Step 1 of 5: Your direction")
    expect(attributeValues(html, "data-testid").filter((id) => id.startsWith("goal-main-"))).toHaveLength(6)
    // The other goals are asked once there is a main one.
    expect(html).not.toContain("goal-other-")
    expect(disabled(html, "survey-next")).toBe(true)
  })

  it("with a main goal: it is chosen, the others leave it out, and Next is open", () => {
    const html = view(apply(fresh(), { type: "goal.main", goal: "grow_or_make" }))
    expect(checked(html, "goal-main-grow_or_make")).toBe(true)
    expect(html).not.toContain("goal-other-grow_or_make")
    expect(attributeValues(html, "data-testid").filter((id) => id.startsWith("goal-other-"))).toHaveLength(5)
    expect(disabled(html, "survey-next")).toBe(false)
  })

  it("resources: all thirteen, 'none yet' and 'not sure'", () => {
    const state = { ...apply(fresh(), { type: "resources.none" }), step: "resources" as const }
    const html = view(state)
    expect(attributeValues(html, "data-testid").filter((id) => id.startsWith("resource-"))).toHaveLength(13)
    expect(checked(html, "resources-none")).toBe(true)
    expect(textOf(html)).toContain("Kitchen, land or growing space")
    const unsure = view({ ...apply(state, { type: "resources.unsure" }) })
    expect(checked(unsure, "resources-unsure")).toBe(true)
    expect(checked(unsure, "resources-none")).toBe(false)
  })

  it("how you'll take part: time always; selling on your own or with others only for a selling goal", () => {
    const buyer = { ...apply(fresh(), { type: "goal.main", goal: "get_needs_met" }), step: "participation" as const }
    expect(attributeValues(view(buyer), "data-testid").filter((id) => id.startsWith("time-"))).toHaveLength(4)
    expect(view(buyer)).not.toContain("selling-with-")
    const seller = apply(buyer, { type: "goal.other", goal: "trade_goods" })
    expect(textOf(view(seller))).toContain("On my own With other people")
  })

  it("the starting build is the backend's preview, with the kind of stall to choose, the suggestion first", () => {
    const state = { ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "preview" as const }
    const html = view(state)
    expect(attributeValues(elementWith(html, "data-testid", "preview-destinations") ?? "", "data-capability")).toEqual([
      "stall.status",
      "market.browse",
      "exchanges.buying",
      "messages",
      "wishlist",
      "build",
    ])
    const kinds = attributeValues(html, "data-testid").filter((id) => id.startsWith("playbook-"))
    expect(kinds.slice(0, 4)).toEqual(["playbook-harvest", "playbook-service", "playbook-cycle", "playbook-grove"])
    expect(kinds).toHaveLength(11)
    expect(checked(html, "playbook-harvest")).toBe(true)
    expect(textOf(elementWith(html, "data-testid", "playbook-harvest") ?? "")).toBe("Harvest (suggested)")
    expect(textOf(elementWith(html, "data-testid", "preview-stall") ?? "")).toContain(
      "Once an organizer approves it, it starts with: Product listings, Seasons, Volunteer sign-ups, Donations, Recurring orders, Customer support, Harvest records, Garden plots, Farm profile."
    )
    expect(textOf(elementWith(html, "data-testid", "preview-reasons") ?? "")).toContain("Of the 11 kinds of stall, Harvest makes the most of that.")
  })

  it("a buyer's preview has no stall to choose", () => {
    const body = buildBody()
    const state = {
      ...initialSurveyState(read({ ...body, preview: { ...body.preview, decision: buyerDecisionBody() } })),
      step: "preview" as const,
    }
    const html = view(state)
    expect(html).not.toContain("playbook-")
    expect(html).not.toContain("preview-stall")
  })

  it("entering the market: an optional name, at most forty characters, and Accept", () => {
    const entering = { ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "enter" as const }
    const html = view(entering)
    expect(textOf(elementWith(html, "data-testid", "survey-accept") ?? "")).toBe("Accept and enter the market")
    expect(disabled(html, "survey-accept")).toBe(false)
    const long = view(apply(entering, { type: "display_name", value: "x".repeat(41) }))
    expect(textOf(long)).toContain("At most 40 characters.")
    expect(long).toContain('aria-invalid="true"')
    expect(disabled(long, "survey-accept")).toBe(true)
  })

  it("while a request is out every control of the step is disabled, together, and the step says it is saving", () => {
    const steps = ["direction", "resources", "participation", "preview", "enter"] as const
    const base = initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" }, participation: { selling_with: "solo" } }))
    for (const step of steps) {
      const idle = view({ ...base, step })
      const fields = elementWith(idle, "data-testid", "survey-step-fields") ?? ""
      // Idle: the fieldset and every control in it can be used.
      expect({ step, disabled: fields.slice(0, fields.indexOf(">")).includes('disabled=""') }).toEqual({ step, disabled: false })
      expect({ step, controls: fields.includes("<input") }).toEqual({ step, controls: true })
      expect({ step, disabledControl: fields.includes('disabled=""') }).toEqual({ step, disabledControl: false })
      expect(idle).not.toContain("survey-saving")

      const busy = view({ ...base, step }, { busy: true })
      const busyFields = elementWith(busy, "data-testid", "survey-step-fields") ?? ""
      // Busy: the one fieldset disables everything in it, the name input included.
      expect({ step, disabled: busyFields.slice(0, busyFields.indexOf(">")).includes('disabled=""') }).toEqual({ step, disabled: true })
      expect(textOf(elementWith(busy, "data-testid", "survey-saving") ?? "")).toBe("Saving…")
      expect(busy).toContain('aria-busy="true"')
    }
  })

  it("the name for the market, when too long, is described by its error", () => {
    const entering = { ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "enter" as const }
    const html = view(apply(entering, { type: "display_name", value: "x".repeat(41) }))
    const input = elementWith(html, "data-testid", "display-name") ?? ""
    expect(attributeValues(input.slice(0, input.indexOf(">")), "aria-describedby")).toEqual(["display-name-error"])
    expect(html).toContain(' id="display-name-error"')
  })

  it("an Accept that may be retried says so, and is the same button", () => {
    const html = view({ ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "enter", applyKey: newIdempotencyKey() })
    expect(textOf(elementWith(html, "data-testid", "survey-accept") ?? "")).toBe("Try again")
  })

  it("what apply said is missing is listed, by step", () => {
    const html = view({ ...initialSurveyState(buildAt(3, {})), missing: ["goals.main"] })
    expect(textOf(elementWith(html, "data-testid", "survey-missing") ?? "")).toBe("Your direction: choose your main goal.")
  })

  it("a notice that the session ended offers to sign in", () => {
    const html = view({ ...initialSurveyState(buildAt(3, {})), notice: { tone: "error", text: "Your session has ended.", signIn: true } })
    const notice = elementWith(html, "data-testid", "survey-notice") ?? ""
    expect(textOf(notice)).toBe("Your session has ended. Sign in again")
    expect(attributeValues(notice, "href")).toEqual(["/us/user"])
  })

  it("once accepted: the version, and the way home; a replay reads the same, never 'nothing changed'", () => {
    // A replay is what a member sees when the first answer was lost on the
    // way back: to them, this is the first word that the build was saved.
    const done = { ...initialSurveyState(buildAt(3, {})), applied: { version: 2, replayed: false } }
    const sentence = "Version 2 of your build is saved. Your portal now puts what you chose first."
    expect(textOf(elementWith(view(done), "data-testid", "survey-done") ?? "")).toContain(sentence)
    expect(attributeValues(view(done), "href")).toContain("/us/user")
    const replayed = textOf(view({ ...done, applied: { version: 2, replayed: true } }))
    expect(replayed).toContain(sentence)
    expect(replayed).not.toContain("Nothing changed")
  })

  it("a notice that the build couldn't be read again offers to load the page, not to sign in", () => {
    const html = view({ ...initialSurveyState(buildAt(3, {})), notice: { tone: "error", text: "Changed. It couldn't be loaded just now.", reload: true } })
    const notice = elementWith(html, "data-testid", "survey-notice") ?? ""
    expect(textOf(notice)).toBe("Changed. It couldn't be loaded just now. Load this page again")
    expect(notice).toContain('data-testid="survey-reload"')
    expect(textOf(notice)).not.toContain("Sign in")
  })

  it("rebuilding says so, and an applied build that names something retired says what was left out", () => {
    const applied = read(appliedBuildBody())
    const dropped = { ...applied, applied: { ...applied.applied!, dropped: ["stall"] } }
    const html = view({ ...initialSurveyState(dropped), step: "preview" })
    expect(textOf(html)).toContain("Change your build")
    expect(textOf(html)).toContain("Part of your build is no longer offered, so it was left out: the kind of stall you chose.")
  })

  it("no step prompts a purchase or an upgrade, or mentions XP or levels", () => {
    const base = initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" }, participation: { selling_with: "solo" } }))
    for (const step of ["direction", "resources", "participation", "preview", "enter"] as const) {
      const text = textOf(view({ ...base, step }))
      expect({ step, hit: FORBIDDEN_WORDING.exec(text)?.[0] ?? null }).toEqual({ step, hit: null })
    }
  })
})

describe("what the survey does with the member's choices", () => {
  const typed = (state: SurveyState) => {
    h.hooks = "stood-in"
    h.state = state
    const element = PortalSurvey({ build: state.build }) as ReactElement<SurveyViewProps>
    return element.props
  }
  const settle = () => Promise.all(h.transitions)

  let fetchSpy: ReturnType<typeof vi.fn>
  let storage: { setItem: ReturnType<typeof vi.fn> }
  beforeEach(() => {
    fetchSpy = vi.fn()
    storage = { setItem: vi.fn() }
    vi.stubGlobal("fetch", fetchSpy)
    vi.stubGlobal("localStorage", storage)
    vi.stubGlobal("sessionStorage", storage)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("Next saves the step's answers through savePortalDraft, from the revision read, and nothing else is sent", async () => {
    // Within the forty characters a name may have, and found nowhere it should not be.
    const name = `Okra ${opaque("t").slice(0, 14)}`
    const state = apply(initialSurveyState(buildAt(4, {})), { type: "goal.main", goal: "help_others" }, { type: "display_name", value: name })
    h.savePortalDraft.mockResolvedValue({ ok: true, build: buildAt(5, { goals: { main: "help_others" }, display_name: name }) })
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "info")]

    typed(state).onNext()
    await settle()

    expect(h.savePortalDraft).toHaveBeenCalledTimes(1)
    expect(h.savePortalDraft).toHaveBeenCalledWith({ baseRevision: 4, answers: { goals: { main: "help_others" }, display_name: name } })
    expect(h.applyPortalBuild).not.toHaveBeenCalled()
    expect(h.dispatched).toEqual([expect.objectContaining({ type: "saved", next: "resources" })])
    // What the member typed went to the data layer's function and nowhere else.
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(storage.setItem).not.toHaveBeenCalled()
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(name)
    for (const log of logs) log.mockRestore()
  })

  it("choosing a kind of stall saves it at once, for a new preview", async () => {
    const state = { ...initialSurveyState(buildAt(4, { goals: { main: "grow_or_make" } })), step: "preview" as const }
    h.savePortalDraft.mockResolvedValue({ ok: true, build: buildAt(5, { goals: { main: "grow_or_make" }, stall: { playbook: "kitchen" } }) })

    typed(state).onChoosePlaybook("kitchen")
    await settle()

    expect(h.dispatched[0]).toEqual({ type: "playbook", playbook: "kitchen" })
    expect(h.savePortalDraft).toHaveBeenCalledWith({ baseRevision: 4, answers: { goals: { main: "grow_or_make" }, stall: { playbook: "kitchen" } } })
  })

  it("Accept applies the preview shown with a key made for this action, and nothing else is sent", async () => {
    const state = { ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "enter" as const }
    h.applyPortalBuild.mockResolvedValue({ ok: true, created: true, replayed: false, version: 1, build: read(appliedBuildBody()), idempotencyKey: newIdempotencyKey() })

    typed(state).onAccept()
    await settle()

    expect(h.savePortalDraft).not.toHaveBeenCalled()
    expect(h.applyPortalBuild).toHaveBeenCalledTimes(1)
    const [input] = h.applyPortalBuild.mock.calls[0]
    expect(input).toEqual({ revision: 3, previewDigest: DIGEST, idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("Accept again after a failure that may have reached the backend is the same request", async () => {
    const kept = newIdempotencyKey()
    const state = { ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "enter" as const, applyKey: kept }
    h.applyPortalBuild.mockResolvedValue({ ok: false, reason: "unavailable", message: "No answer.", idempotencyKey: kept })

    typed(state).onAccept()
    await settle()

    expect(h.applyPortalBuild.mock.calls[0][0]).toMatchObject({ idempotencyKey: kept })
  })

  describe("where focus goes", () => {
    /**
     * Mount with one state, then render again with another, running the
     * effects as React would after each commit. The refs are those
     * `PortalSurvey` makes, in order: heading, notice, last shown step.
     */
    const focusAcross = (first: SurveyState, then: SurveyState) => {
      h.hooks = "stood-in"
      h.state = first
      typed(first)
      const [heading, notice, shown] = h.refs as Array<{ current: unknown }>
      heading.current = { focus: vi.fn() }
      notice.current = { focus: vi.fn() }
      for (const effect of h.effects) effect.run()
      const atMount = { heading: (heading.current as { focus: ReturnType<typeof vi.fn> }).focus.mock.calls.length, notice: (notice.current as { focus: ReturnType<typeof vi.fn> }).focus.mock.calls.length }
      // The second render keeps the same refs, as React does.
      h.effects.length = 0
      h.refs.length = 0
      const kept = [heading, notice, shown]
      h.state = then
      typed(then)
      h.refs.forEach((ref, index) => (ref.current = kept[index].current))
      for (const effect of h.effects) effect.run()
      return {
        atMount,
        heading: (heading.current as { focus: ReturnType<typeof vi.fn> }).focus.mock.calls.length,
        notice: (notice.current as { focus: ReturnType<typeof vi.fn> }).focus.mock.calls.length,
      }
    }
    const at = (step: SurveyState["step"], over: Partial<SurveyState> = {}) => ({
      ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })),
      step,
      ...over,
    })

    it("nowhere when the survey opens", () => {
      expect(focusAcross(at("direction"), at("direction")).atMount).toEqual({ heading: 0, notice: 0 })
    })

    it("to the new step's heading when the step changes", () => {
      expect(focusAcross(at("direction"), at("resources"))).toMatchObject({ heading: 1, notice: 0 })
    })

    it("to the notice when something failed", () => {
      const failed = at("direction", { notice: { tone: "error", text: "We couldn't reach the server just now." } })
      expect(focusAcross(at("direction"), failed)).toMatchObject({ heading: 0, notice: 1 })
    })

    it("not to a notice that only informs", () => {
      const informed = at("direction", { notice: { tone: "info", text: "Your build changed." } })
      expect(focusAcross(at("direction"), informed)).toMatchObject({ notice: 0 })
    })
  })

  it("Back goes back without sending anything", () => {
    const props = typed({ ...initialSurveyState(buildAt(3, { goals: { main: "grow_or_make" } })), step: "resources" })
    props.onBack()
    expect(h.dispatched).toEqual([{ type: "step", step: "direction" }])
    expect(h.savePortalDraft).not.toHaveBeenCalled()
  })
})
