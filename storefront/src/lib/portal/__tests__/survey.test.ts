import { readFileSync } from "fs"
import path from "path"

import { newIdempotencyKey } from "@/components/sections/Portal/idempotency-key"
import { describe, expect, it, vi } from "vitest"

import type { ApplyPortalBuildResult, SavePortalDraftResult } from "@/lib/data/portal"
import {
  acceptBuild,
  canGoOn,
  initialSurveyState,
  isSelling,
  resumeStep,
  saveStep,
  surveyReducer,
  type SurveyAction,
  type SurveyDeps,
  type SurveyState,
} from "../survey"
import { readPortalBuild, type PortalAnswers, type PortalBuild } from "../types"
import { DIGEST, appliedBuildBody, buildBody } from "./fixtures"

/**
 * The survey that builds a member's portal (lib/portal/survey.ts), without
 * React: its reducer, and the two calls it makes, saving a step and
 * accepting the build, against stand-ins for the data layer.
 */

const read = (body: unknown): PortalBuild => {
  const build = readPortalBuild(body)
  if (!build) throw new Error("fixture is not a build")
  return build
}

/** A build whose draft is at `revision` with `answers`, previewing the contract's decision. */
const buildAt = (revision: number, answers: PortalAnswers = {}, digest = DIGEST): PortalBuild => {
  const body = buildBody()
  return read({ ...body, draft: { ...body.draft, revision, answers }, preview: { ...body.preview, digest } })
}

const OTHER_DIGEST = "f".repeat(64)

/** The data layer, stood in for. Each call is answered by the next of its answers. */
type ApplyInput = Parameters<SurveyDeps["applyPortalBuild"]>[0]

/**
 * The data layer, stood in for. Each call is answered by the next of its
 * answers; an apply answer may be a function of the request, to echo the key
 * it was sent with as the real one does. Keys are made at run time.
 */
function stand(
  answers: { save?: SavePortalDraftResult[]; apply?: Array<ApplyPortalBuildResult | Error | ((input: ApplyInput) => ApplyPortalBuildResult)> } = {}
) {
  const saves = [...(answers.save ?? [])]
  const applies = [...(answers.apply ?? [])]
  const deps = {
    savePortalDraft: vi.fn(async (_input: Parameters<SurveyDeps["savePortalDraft"]>[0]) => {
      const next = saves.shift()
      if (!next) throw new Error("no save answer declared")
      return next
    }),
    applyPortalBuild: vi.fn(async (input: ApplyInput) => {
      const next = applies.shift()
      if (!next) throw new Error("no apply answer declared")
      if (next instanceof Error) throw next
      return typeof next === "function" ? next(input) : next
    }),
    newKey: vi.fn(() => newIdempotencyKey()),
  } satisfies SurveyDeps
  return deps
}

/** The keys the stand-in made, in order. */
const made = (deps: ReturnType<typeof stand>) => deps.newKey.mock.results.map((result) => result.value as string)

/** Dispatch into a state, and keep every action. */
function recorder(start: SurveyState) {
  let state = start
  const actions: SurveyAction[] = []
  return {
    dispatch: (action: SurveyAction) => {
      actions.push(action)
      state = surveyReducer(state, action)
    },
    get state() {
      return state
    },
    actions,
  }
}

const growing: PortalAnswers = {
  goals: { main: "grow_or_make" },
  resources: { selected: ["land"] },
  participation: { time: "some" },
}

describe("where a member starts", () => {
  it("a new member starts at their direction; one who stopped resumes at the first step they had not answered", () => {
    expect(resumeStep({})).toBe("direction")
    expect(resumeStep({ goals: { main: "get_needs_met" } })).toBe("resources")
    expect(resumeStep({ goals: { main: "get_needs_met" }, resources: { selected: [] } })).toBe("participation")
    expect(resumeStep(growing)).toBe("preview")
  })

  it("a draft that lost answers says so when it opens", () => {
    const body = buildBody()
    const state = initialSurveyState(read({ ...body, draft: { ...body.draft, dropped: ["resources.selected"] } }))
    expect(state.notice).toEqual({
      tone: "info",
      text: "Some of your saved answers no longer apply and were left out: some of the resources you chose. Check this step and save again.",
    })
  })
})

describe("the answers", () => {
  const start = () => initialSurveyState(buildAt(0))

  it("a main goal leaves the others; picking another main takes it out of the others", () => {
    let state = surveyReducer(start(), { type: "goal.main", goal: "get_needs_met" })
    state = surveyReducer(state, { type: "goal.other", goal: "grow_or_make" })
    state = surveyReducer(state, { type: "goal.main", goal: "grow_or_make" })
    expect(state.answers.goals).toEqual({ main: "grow_or_make" })
    // The main goal cannot also be another goal.
    expect(surveyReducer(state, { type: "goal.other", goal: "grow_or_make" }).answers.goals).toEqual({ main: "grow_or_make" })
  })

  it("resources toggle; 'none yet' clears them; 'not sure' is its own answer", () => {
    let state = surveyReducer(start(), { type: "resource", resource: "land" })
    state = surveyReducer(state, { type: "resource", resource: "time" })
    state = surveyReducer(state, { type: "resource", resource: "land" })
    expect(state.answers.resources).toEqual({ selected: ["time"] })
    state = surveyReducer(state, { type: "resources.unsure" })
    expect(state.answers.resources).toEqual({ selected: ["time"], unsure: true })
    state = surveyReducer(state, { type: "resources.none" })
    expect(state.answers.resources).toEqual({ selected: [] })
  })

  it("the kind of stall: a choice is kept with its roles; the suggestion is no choice at all", () => {
    let state = surveyReducer(start(), { type: "playbook", playbook: "kitchen" })
    expect(state.answers.stall).toEqual({ playbook: "kitchen" })
    state = { ...state, answers: { ...state.answers, stall: { playbook: "kitchen", roles: ["harvest"] } } }
    state = surveyReducer(state, { type: "playbook", playbook: "grove" })
    expect(state.answers.stall).toEqual({ playbook: "grove", roles: ["harvest"] })
    expect(surveyReducer(state, { type: "playbook", playbook: null }).answers).not.toHaveProperty("stall")
  })

  it("selling is any selling goal, main or other", () => {
    expect(isSelling({ goals: { main: "get_needs_met" } })).toBe(false)
    expect(isSelling({ goals: { main: "get_needs_met", others: ["trade_goods"] } })).toBe(true)
    expect(isSelling({ goals: { main: "offer_services" } })).toBe(true)
    expect(isSelling({})).toBe(false)
  })

  it("the direction needs a main goal before going on; the name, at most forty characters", () => {
    expect(canGoOn(start())).toBe(false)
    expect(canGoOn(surveyReducer(start(), { type: "goal.main", goal: "organize" }))).toBe(true)
    const entering = { ...start(), step: "enter" as const }
    expect(canGoOn(surveyReducer(entering, { type: "display_name", value: "x".repeat(40) }))).toBe(true)
    expect(canGoOn(surveyReducer(entering, { type: "display_name", value: "x".repeat(41) }))).toBe(false)
    // Counted in characters, as the backend counts it: 40 emoji are 80 UTF-16 units.
    expect(canGoOn(surveyReducer(entering, { type: "display_name", value: "🌱".repeat(40) }))).toBe(true)
  })
})

describe("saving a step", () => {
  it("sends the whole draft from the revision it read, then goes on with what the backend saved", async () => {
    const saved = buildAt(1, { goals: { main: "grow_or_make" } })
    const deps = stand({ save: [{ ok: true, build: saved }] })
    const r = recorder(surveyReducer(initialSurveyState(buildAt(0)), { type: "goal.main", goal: "grow_or_make" }))

    await saveStep(r.state, "resources", deps, r.dispatch)

    expect(deps.savePortalDraft).toHaveBeenCalledTimes(1)
    expect(deps.savePortalDraft).toHaveBeenCalledWith({ baseRevision: 0, answers: { goals: { main: "grow_or_make" } } })
    expect(r.state.step).toBe("resources")
    expect(r.state.build.draft.revision).toBe(1)
    expect(r.state.dirty).toBe(false)
  })

  it("sends nothing when nothing changed, and just goes on", async () => {
    const deps = stand()
    const r = recorder(initialSurveyState(buildAt(2, growing)))
    await saveStep({ ...r.state, step: "resources" }, "participation", deps, r.dispatch)
    expect(deps.savePortalDraft).not.toHaveBeenCalled()
    expect(r.actions).toEqual([{ type: "step", step: "participation" }])
  })

  it("the name for the market is sent trimmed, on one line, and left out when empty", async () => {
    const deps = stand({ save: [{ ok: true, build: buildAt(3, growing) }, { ok: true, build: buildAt(4, growing) }] })
    const base = initialSurveyState(buildAt(2, growing))
    await saveStep(surveyReducer(base, { type: "display_name", value: "  Okra \n Queen " }), null, deps, () => {})
    await saveStep(surveyReducer(base, { type: "display_name", value: "   " }), null, deps, () => {})
    expect(deps.savePortalDraft.mock.calls.map(([input]) => input.answers.display_name)).toEqual(["Okra Queen", undefined])
    expect(deps.savePortalDraft.mock.calls[1][0].answers).not.toHaveProperty("display_name")
  })

  it("a name that is too long is not sent", async () => {
    const deps = stand()
    const r = recorder(surveyReducer(initialSurveyState(buildAt(2, growing)), { type: "display_name", value: "x".repeat(41) }))
    await saveStep(r.state, "enter", deps, r.dispatch)
    expect(deps.savePortalDraft).not.toHaveBeenCalled()
    expect(r.state.notice).toEqual({ tone: "error", text: "A name for the market is at most 40 characters." })
  })

  it("a 409 loads what the backend has now, says so, and stays on the step", async () => {
    const theirs = buildAt(5, { goals: { main: "help_others" } })
    const deps = stand({
      save: [{ ok: false, reason: "revision_conflict", message: "Your build changed since you opened it, perhaps on another device. This is how it stands now.", currentRevision: 5, build: theirs }],
    })
    const r = recorder({ ...surveyReducer(initialSurveyState(buildAt(2, growing)), { type: "resource", resource: "time" }), step: "resources" })

    await saveStep(r.state, "participation", deps, r.dispatch)

    expect(r.state.step).toBe("resources")
    expect(r.state.build).toBe(theirs)
    expect(r.state.answers).toEqual({ goals: { main: "help_others" } })
    expect(r.state.dirty).toBe(false)
    expect(r.state.notice).toEqual({
      tone: "info",
      text: "Your build changed since you opened it, perhaps on another device. This is how it stands now. Your changes on this step were not saved; make them again.",
    })
  })

  it("a 409 whose re-read found the session over keeps the answers and offers to sign in", async () => {
    const deps = stand({
      save: [{ ok: false, reason: "revision_conflict", message: "Changed.", currentRevision: null, build: null, rereadFailure: "signed_out" }],
    })
    const r = recorder(surveyReducer(initialSurveyState(buildAt(2, growing)), { type: "resource", resource: "time" }))
    await saveStep(r.state, "participation", deps, r.dispatch)
    expect(r.state.answers.resources?.selected).toEqual(["land", "time"])
    expect(r.state.notice).toEqual({ tone: "error", text: "Changed. Your session has ended; sign in again to see it.", signIn: true })
  })

  it.each(["unavailable", "rate_limited", "invalid_request", undefined] as const)(
    "a 409 whose re-read failed for another reason (%s) does not tell a signed-in member to sign in: it offers to load the page again",
    async (rereadFailure) => {
      const deps = stand({
        save: [{ ok: false, reason: "revision_conflict", message: "Changed.", currentRevision: null, build: null, ...(rereadFailure ? { rereadFailure } : {}) }],
      })
      const r = recorder(surveyReducer(initialSurveyState(buildAt(2, growing)), { type: "resource", resource: "time" }))
      await saveStep(r.state, "participation", deps, r.dispatch)
      expect(r.state.notice).toEqual({ tone: "error", text: "Changed. It couldn't be loaded just now; load this page again to see it.", reload: true })
    }
  )

  it.each([
    [{ ok: false, reason: "rate_limited", message: "Too many requests just now. Wait a moment and try again.", retryAfterSeconds: 30 }, "Too many requests just now. Wait a moment and try again. You can try again in about 30 seconds.", undefined],
    [{ ok: false, reason: "signed_out", message: "Your session has ended. Sign in again to continue." }, "Your session has ended. Sign in again to continue.", true],
    [{ ok: false, reason: "unavailable", message: "We couldn't load this part of your account just now." }, "We couldn't load this part of your account just now.", undefined],
  ] as const)("a failure keeps the answers and says what happened (%#)", async (answer, text, signIn) => {
    const deps = stand({ save: [answer as SavePortalDraftResult] })
    const r = recorder(surveyReducer(initialSurveyState(buildAt(2, growing)), { type: "resource", resource: "time" }))
    await saveStep(r.state, "participation", deps, r.dispatch)
    expect(r.state.step).toBe("preview")
    expect(r.state.dirty).toBe(true)
    expect(r.state.notice).toEqual({ tone: "error", text, ...(signIn ? { signIn } : {}) })
  })

  it("a server action that could not be reached keeps the answers", async () => {
    const deps = stand({ save: [] })
    const r = recorder(surveyReducer(initialSurveyState(buildAt(2, growing)), { type: "resource", resource: "time" }))
    await saveStep(r.state, "participation", deps, r.dispatch)
    expect(r.state.dirty).toBe(true)
    expect(r.state.notice?.text).toBe("We couldn't reach the server just now. Your answers are still here; try again in a moment.")
  })
})

describe("accepting the build", () => {
  const ready = () => ({ ...initialSurveyState(buildAt(3, growing)), step: "enter" as const })
  const applied = (build = read(appliedBuildBody())): ApplyPortalBuildResult => ({
    ok: true,
    created: true,
    replayed: false,
    version: 1,
    build,
    idempotencyKey: newIdempotencyKey(),
  })
  /** A 5xx, answered as the data layer does: with the key the request was sent with, to retry it. */
  const unavailable = (input: ApplyInput): ApplyPortalBuildResult => ({
    ok: false,
    reason: "unavailable",
    message: "We couldn't load this part of your account just now.",
    idempotencyKey: input.idempotencyKey,
  })

  it("applies exactly the preview shown, from its revision, under a new key", async () => {
    const deps = stand({ apply: [applied()] })
    const r = recorder(ready())

    await acceptBuild(r.state, deps, r.dispatch)

    expect(deps.savePortalDraft).not.toHaveBeenCalled()
    expect(deps.newKey).toHaveBeenCalledTimes(1)
    expect(deps.applyPortalBuild).toHaveBeenCalledWith({ revision: 3, previewDigest: DIGEST, idempotencyKey: made(deps)[0] })
    expect(r.state.applied).toEqual({ version: 1, replayed: false })
    expect(r.state.applyKey).toBeNull()
  })

  it("a retry of the same Accept is sent with the same key, however it failed", async () => {
    const deps = stand({ apply: [unavailable, new Error("the action could not be reached"), applied()] })
    const r = recorder(ready())

    await acceptBuild(r.state, deps, r.dispatch)
    const [first] = made(deps)
    expect(r.state.applyKey).toBe(first)
    expect(r.state.notice?.text).toBe("We couldn't load this part of your account just now.")

    await acceptBuild(r.state, deps, r.dispatch)
    expect(r.state.applyKey).toBe(first)
    expect(r.state.notice?.text).toBe("We couldn't reach the server just now. Your answers are still here; try again in a moment.")

    await acceptBuild(r.state, deps, r.dispatch)
    const keys = deps.applyPortalBuild.mock.calls.map(([input]) => input.idempotencyKey)
    expect(keys).toEqual([first, first, first])
    expect(deps.newKey).toHaveBeenCalledTimes(1)
    expect(r.state.applied).toEqual({ version: 1, replayed: false })
  })

  it("an answer changed WHILE an Accept is out is a new action: that Accept's failure does not give its key back", async () => {
    // Measured in review before the fix: a name typed during Accept, a 500,
    // then Try again sent the first attempt's key with the newer draft.
    const r = recorder(ready())
    const deps = stand({
      apply: [
        (input) => {
          r.dispatch({ type: "display_name", value: "Okra" })
          return unavailable(input)
        },
        applied(),
      ],
      save: [{ ok: true, build: buildAt(4, { ...growing, display_name: "Okra" }) }],
    })

    await acceptBuild(r.state, deps, r.dispatch)
    expect(r.state.applyKey).toBeNull()
    expect(r.state.dirty).toBe(true)
    expect(r.state.notice?.text).toBe("We couldn't load this part of your account just now.")

    await acceptBuild(r.state, deps, r.dispatch)

    const keys = made(deps)
    expect(keys).toHaveLength(2)
    expect(keys[0]).not.toBe(keys[1])
    // The newer draft was saved first, and went with its own key.
    expect(deps.applyPortalBuild.mock.calls.map(([input]) => [input.revision, input.idempotencyKey])).toEqual([
      [3, keys[0]],
      [4, keys[1]],
    ])
  })

  it("changing an answer after a failed Accept is a new action, with a new key", async () => {
    const deps = stand({
      apply: [unavailable, applied()],
      save: [{ ok: true, build: buildAt(4, { ...growing, display_name: "Okra" }) }],
    })
    const r = recorder(ready())
    await acceptBuild(r.state, deps, r.dispatch)
    r.dispatch({ type: "display_name", value: "Okra" })
    expect(r.state.applyKey).toBeNull()

    await acceptBuild(r.state, deps, r.dispatch)

    const keys = made(deps)
    expect(keys).toHaveLength(2)
    expect(keys[0]).not.toBe(keys[1])
    expect(deps.applyPortalBuild.mock.calls.map(([input]) => input.idempotencyKey)).toEqual(keys)
  })

  it("unsaved answers are saved first, and the build is applied from the revision that save made", async () => {
    const deps = stand({ save: [{ ok: true, build: buildAt(4, { ...growing, display_name: "Okra" }) }], apply: [applied()] })
    const r = recorder(surveyReducer(ready(), { type: "display_name", value: "Okra" }))
    await acceptBuild(r.state, deps, r.dispatch)
    expect(deps.savePortalDraft).toHaveBeenCalledWith({ baseRevision: 3, answers: { ...growing, display_name: "Okra" } })
    expect(deps.applyPortalBuild).toHaveBeenCalledWith(expect.objectContaining({ revision: 4, previewDigest: DIGEST }))
  })

  it("if saving changed the preview, nothing is applied: the member sees it first", async () => {
    const deps = stand({ save: [{ ok: true, build: buildAt(4, growing, OTHER_DIGEST) }] })
    const r = recorder(surveyReducer(ready(), { type: "display_name", value: "Okra" }))
    await acceptBuild(r.state, deps, r.dispatch)
    expect(deps.applyPortalBuild).not.toHaveBeenCalled()
    expect(r.state.step).toBe("preview")
    expect(r.state.build.preview.digest).toBe(OTHER_DIGEST)
  })

  it.each(["revision_conflict", "preview_changed", "idempotency_key_reused"] as const)(
    "409 %s: shows the build as it is now, at its preview, and the next Accept is a new action",
    async (reason) => {
      const now = buildAt(6, growing, OTHER_DIGEST)
      const deps = stand({ apply: [{ ok: false, reason, message: `Said for ${reason}.`, currentRevision: 6, build: now }, applied()] })
      const r = recorder(ready())

      await acceptBuild(r.state, deps, r.dispatch)

      expect(r.state.step).toBe("preview")
      expect(r.state.build).toBe(now)
      expect(r.state.applyKey).toBeNull()
      expect(r.state.notice).toEqual({ tone: "info", text: `Said for ${reason}.` })
      await acceptBuild({ ...r.state, step: "enter" }, deps, r.dispatch)
      expect(deps.newKey).toHaveBeenCalledTimes(2)
    }
  )

  it.each([
    ["signed_out", { tone: "error", text: "Moved on. Your session has ended; sign in again to see it.", signIn: true }],
    ["unavailable", { tone: "error", text: "Moved on. It couldn't be loaded just now; load this page again to see it.", reload: true }],
  ] as const)("a 409 at Accept whose re-read failed (%s): sign in only if the session is over", async (rereadFailure, notice) => {
    const deps = stand({ apply: [{ ok: false, reason: "revision_conflict", message: "Moved on.", currentRevision: null, build: null, rereadFailure }] })
    const r = recorder(ready())
    await acceptBuild(r.state, deps, r.dispatch)
    expect(r.state.notice).toEqual(notice)
    expect(r.state.applyKey).toBeNull()
  })

  it("422: sends the member to the step that is missing, with the list", async () => {
    const deps = stand({ apply: [{ ok: false, reason: "draft_incomplete", message: "Choose your main goal before you enter the market.", missing: ["goals.main"] }] })
    const r = recorder(ready())
    await acceptBuild(r.state, deps, r.dispatch)
    expect(r.state.step).toBe("direction")
    expect(r.state.missing).toEqual(["goals.main"])
    expect(r.state.applyKey).toBeNull()
  })

  it("a refusal that cannot be retried drops the key", async () => {
    const deps = stand({ apply: [{ ok: false, reason: "invalid_request", message: "That could not be sent as it was. Reload the page and try again." }] })
    const r = recorder(ready())
    await acceptBuild(r.state, deps, r.dispatch)
    expect(r.state.applyKey).toBeNull()
    expect(r.state.step).toBe("enter")
    expect(r.state.notice?.tone).toBe("error")
  })
})

describe("newIdempotencyKey", () => {
  it("is what apply accepts, and a new one each time", () => {
    const keys = new Set(Array.from({ length: 50 }, () => newIdempotencyKey()))
    expect(keys.size).toBe(50)
    for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9_-]{16,128}$/)
  })

  it("comes from the platform's random source, never Math.random", () => {
    const source = readFileSync(
      path.join(__dirname, "..", "..", "..", "components", "sections", "Portal", "idempotency-key.ts"),
      "utf8"
    )
    expect(source).toContain("crypto.getRandomValues")
    expect(source).not.toMatch(/Math\.random\(/)
  })
})
