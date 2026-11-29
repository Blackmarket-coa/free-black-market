/**
 * The survey that builds a member's portal (`/user/build`; plan §4, contract
 * §5, §6 and §10): its steps, its state, and the two things it asks of the
 * data layer, saving a step and accepting the build.
 *
 * Pure apart from the calls it is handed: the page passes in
 * `savePortalDraft` and `applyPortalBuild` (lib/data/portal.ts) and a way to
 * make an idempotency key, so the whole flow is tested here without React,
 * a browser or a backend.
 *
 * What the member chooses is held here and sent only through those two
 * calls. Nothing is decided here that the backend decides: the preview, the
 * kind of stall suggested and its tools come back in `build.preview`.
 */

import type {
  ApplyPortalBuildResult,
  PortalFailure,
  SavePortalDraftResult,
} from "../data/portal"
import { MISSING_STEP, draftDroppedSentence, waitSentence } from "./presentation"
import {
  DISPLAY_NAME_MAX,
  SELLING_GOAL_IDS,
  type GoalId,
  type PlaybookId,
  type ResourceKey,
  type SellingWithId,
  type TimeId,
} from "./survey-vocabulary"
import type { PortalAnswers, PortalBuild } from "./types"

export const SURVEY_STEPS = ["direction", "resources", "participation", "preview", "enter"] as const
export type SurveyStep = (typeof SURVEY_STEPS)[number]

export const STEP_TITLES: Record<SurveyStep, string> = {
  direction: "Your direction",
  resources: "Your resources",
  participation: "How you'll take part",
  preview: "Your starting build",
  enter: "Enter the market",
}

export type SurveyNotice = {
  tone: "info" | "error" | "success"
  text: string
  /** The customer session is over (and only then): offer to sign in again. */
  signIn?: boolean
  /** The build could not be read again for some other reason: offer to load the page again. */
  reload?: boolean
}

export type SurveyState = {
  step: SurveyStep
  /** What the member has chosen, saved or not. */
  answers: PortalAnswers
  /** The build as the backend last answered it: its revision, its preview, what is applied. */
  build: PortalBuild
  /** Answers changed since the last save. */
  dirty: boolean
  notice: SurveyNotice | null
  /**
   * The idempotency key of the Accept in flight, or of one that failed in a
   * way that may have reached the backend (no answer, a 5xx, a 429, a 401).
   * Pressing Accept again is the SAME action and is sent with this key, so
   * the backend answers it once. Any change to the answers is a new action,
   * and clears it, including a change made while that Accept was in flight:
   * its failure does not put the key back (that once sent one key with two
   * drafts, measured in review).
   */
  applyKey: string | null
  /** Paths apply said it still needs (422 `draft_incomplete`). */
  missing: string[]
  /** What an Accept applied, once it has. */
  applied: { version: number; replayed: boolean } | null
}

export type SurveyAction =
  | { type: "goal.main"; goal: GoalId }
  | { type: "goal.other"; goal: GoalId }
  | { type: "resource"; resource: ResourceKey }
  | { type: "resources.none" }
  | { type: "resources.unsure" }
  | { type: "time"; time: TimeId }
  | { type: "selling_with"; with: SellingWithId }
  /** The kind of stall; null follows the suggestion. */
  | { type: "playbook"; playbook: PlaybookId | null }
  | { type: "display_name"; value: string }
  | { type: "step"; step: SurveyStep }
  | { type: "saved"; build: PortalBuild; next: SurveyStep | null }
  | { type: "conflict"; build: PortalBuild | null; notice: SurveyNotice }
  | { type: "failed"; notice: SurveyNotice }
  | { type: "apply.started"; key: string }
  | { type: "apply.done"; build: PortalBuild; version: number; replayed: boolean }
  | { type: "apply.retryable"; key: string; notice: SurveyNotice }
  | { type: "apply.refused"; build: PortalBuild | null; notice: SurveyNotice; step: SurveyStep }
  | { type: "apply.incomplete"; missing: string[]; notice: SurveyNotice; step: SurveyStep }

/** Whether the answers include a goal that sells, main or other (contract §6). */
export function isSelling(answers: PortalAnswers): boolean {
  const goals = [answers.goals?.main, ...(answers.goals?.others ?? [])]
  return goals.some((goal) => goal !== undefined && (SELLING_GOAL_IDS as readonly string[]).includes(goal))
}

/** Where a member who comes back resumes: the first step they have not answered, else the preview. */
export function resumeStep(answers: PortalAnswers): SurveyStep {
  if (!answers.goals?.main) return "direction"
  if (answers.resources === undefined) return "resources"
  if (answers.participation?.time === undefined) return "participation"
  return "preview"
}

export function initialSurveyState(build: PortalBuild): SurveyState {
  const sentence = draftDroppedSentence(build.draft.dropped)
  return {
    step: resumeStep(build.draft.answers),
    answers: structuredClone(build.draft.answers),
    build,
    dirty: false,
    notice: sentence ? { tone: "info", text: sentence } : null,
    applyKey: null,
    missing: [],
    applied: null,
  }
}

const stepIndex = (step: SurveyStep) => SURVEY_STEPS.indexOf(step)
export const nextStep = (step: SurveyStep): SurveyStep | null => SURVEY_STEPS[stepIndex(step) + 1] ?? null
export const previousStep = (step: SurveyStep): SurveyStep | null => SURVEY_STEPS[stepIndex(step) - 1] ?? null

/** The display name as it will be sent: one line, trimmed; undefined when empty. */
export const normalisedDisplayName = (value: string | undefined): string | undefined => {
  const text = (value ?? "").replace(/\s+/g, " ").trim()
  return text ? text : undefined
}

/** Longer than the backend allows, counted in characters (code points), as the backend counts it. */
export const displayNameTooLong = (value: string | undefined): boolean =>
  [...(normalisedDisplayName(value) ?? "")].length > DISPLAY_NAME_MAX

/** Whether the member may leave this step going forward. Every answer is optional except the main goal. */
export function canGoOn(state: SurveyState): boolean {
  if (state.step === "direction") return Boolean(state.answers.goals?.main)
  if (state.step === "enter") return !displayNameTooLong(state.answers.display_name)
  return true
}

/** An edit to the answers: a new action, so any key kept for a retry goes. */
const edited = (state: SurveyState, answers: PortalAnswers): SurveyState => ({
  ...state,
  answers,
  dirty: true,
  applyKey: null,
  applied: null,
  missing: [],
  notice: state.notice?.tone === "info" ? state.notice : null,
})

const toggled = <T>(list: readonly T[] | undefined, item: T): T[] =>
  (list ?? []).includes(item) ? (list ?? []).filter((x) => x !== item) : [...(list ?? []), item]

export function surveyReducer(state: SurveyState, action: SurveyAction): SurveyState {
  const a = state.answers
  switch (action.type) {
    case "goal.main": {
      const others = (a.goals?.others ?? []).filter((goal) => goal !== action.goal)
      return edited(state, { ...a, goals: { main: action.goal, ...(others.length ? { others } : {}) } })
    }
    case "goal.other": {
      if (a.goals?.main === action.goal) return state
      const others = toggled(a.goals?.others, action.goal)
      return edited(state, { ...a, goals: { ...a.goals, others } })
    }
    case "resource":
      return edited(state, { ...a, resources: { ...a.resources, selected: toggled(a.resources?.selected, action.resource) } })
    case "resources.none":
      return edited(state, { ...a, resources: { selected: [] } })
    case "resources.unsure":
      return edited(state, { ...a, resources: { ...a.resources, selected: a.resources?.selected ?? [], unsure: !a.resources?.unsure } })
    case "time":
      return edited(state, { ...a, participation: { ...a.participation, time: action.time } })
    case "selling_with":
      return edited(state, { ...a, participation: { ...a.participation, selling_with: action.with } })
    case "playbook": {
      const { stall: _previous, ...rest } = a
      return edited(
        state,
        action.playbook === null
          ? rest
          : { ...rest, stall: { playbook: action.playbook, ...(a.stall?.roles ? { roles: a.stall.roles } : {}) } }
      )
    }
    case "display_name":
      return edited(state, { ...a, display_name: action.value })
    case "step":
      return { ...state, step: action.step, notice: null }
    case "saved":
      return {
        ...state,
        build: action.build,
        answers: structuredClone(action.build.draft.answers),
        dirty: false,
        step: action.next ?? state.step,
        notice: null,
      }
    case "conflict":
      return action.build
        ? {
            ...state,
            build: action.build,
            answers: structuredClone(action.build.draft.answers),
            dirty: false,
            applyKey: null,
            notice: action.notice,
          }
        : { ...state, notice: action.notice }
    case "failed":
      return { ...state, notice: action.notice }
    case "apply.started":
      return { ...state, applyKey: action.key, notice: null, missing: [] }
    case "apply.done":
      return {
        ...state,
        build: action.build,
        answers: structuredClone(action.build.draft.answers),
        dirty: false,
        applyKey: null,
        applied: { version: action.version, replayed: action.replayed },
        notice: null,
      }
    case "apply.retryable":
      // The key stays only if nothing was changed since this attempt began:
      // `apply.started` set it, and any edit since has cleared it.
      return { ...state, applyKey: state.applyKey === action.key ? action.key : null, notice: action.notice }
    case "apply.refused":
      return {
        ...state,
        ...(action.build
          ? { build: action.build, answers: structuredClone(action.build.draft.answers), dirty: false }
          : {}),
        applyKey: null,
        step: action.step,
        notice: action.notice,
      }
    case "apply.incomplete":
      return { ...state, applyKey: null, missing: action.missing, step: action.step, notice: action.notice }
  }
}

/* ---------------------------------------------------------------------------
 * What the survey asks of the data layer
 * ------------------------------------------------------------------------- */

export type SurveyDeps = {
  savePortalDraft: (input: { baseRevision: number; answers: PortalAnswers }) => Promise<SavePortalDraftResult>
  applyPortalBuild: (input: {
    revision: number
    previewDigest: string
    idempotencyKey?: string
  }) => Promise<ApplyPortalBuildResult>
  /** A new idempotency key, for a new Accept: 16 to 128 of `[A-Za-z0-9_-]`. */
  newKey: () => string
}

type Dispatch = (action: SurveyAction) => void

const NO_ANSWER =
  "We couldn't reach the server just now. Your answers are still here; try again in a moment."

/**
 * What to say when the backend refused (409) and the build could not be read
 * again. Sign in again only if the session is what ended; otherwise the
 * member is still signed in and the page just needs loading again.
 */
function unreadNotice(message: string, rereadFailure: PortalFailure["reason"] | undefined): SurveyNotice {
  return rereadFailure === "signed_out"
    ? { tone: "error", text: `${message} Your session has ended; sign in again to see it.`, signIn: true }
    : { tone: "error", text: `${message} It couldn't be loaded just now; load this page again to see it.`, reload: true }
}

/** A failure every portal call can answer, as a notice. */
export function failureNotice(failure: PortalFailure): SurveyNotice {
  if (failure.reason === "rate_limited") {
    return { tone: "error", text: `${failure.message} ${waitSentence(failure.retryAfterSeconds)}` }
  }
  return { tone: "error", text: failure.message, ...(failure.reason === "signed_out" ? { signIn: true } : {}) }
}

/** The answers to send for this state: the display name as it will be stored. */
export function answersToSend(answers: PortalAnswers): PortalAnswers {
  const { display_name, ...rest } = answers
  const name = normalisedDisplayName(display_name)
  return name ? { ...rest, display_name: name } : rest
}

/**
 * Save the draft, then go to `next` (or stay, for null). Nothing is sent when
 * nothing changed. A 409 reads what the backend has now and says so: the
 * step's changes were not saved over it.
 */
export async function saveStep(
  state: SurveyState,
  next: SurveyStep | null,
  deps: SurveyDeps,
  dispatch: Dispatch
): Promise<PortalBuild | null> {
  if (!state.dirty) {
    if (next) dispatch({ type: "step", step: next })
    return state.build
  }
  if (displayNameTooLong(state.answers.display_name)) {
    dispatch({
      type: "failed",
      notice: { tone: "error", text: `A name for the market is at most ${DISPLAY_NAME_MAX} characters.` },
    })
    return null
  }

  let result: SavePortalDraftResult
  try {
    result = await deps.savePortalDraft({
      baseRevision: state.build.draft.revision,
      answers: answersToSend(state.answers),
    })
  } catch {
    dispatch({ type: "failed", notice: { tone: "error", text: NO_ANSWER } })
    return null
  }

  if (result.ok) {
    dispatch({ type: "saved", build: result.build, next })
    return result.build
  }
  if (result.reason === "revision_conflict") {
    dispatch({
      type: "conflict",
      build: result.build,
      notice: result.build
        ? { tone: "info", text: `${result.message} Your changes on this step were not saved; make them again.` }
        : unreadNotice(result.message, result.rereadFailure),
    })
    return null
  }
  dispatch({ type: "failed", notice: failureNotice(result) })
  return null
}

/**
 * Accept the build: save what is unsaved, then apply exactly the preview the
 * member was shown, under one idempotency key for this action.
 *
 * The key is made here, before anything is sent, and kept when the attempt
 * may have reached the backend, so pressing Accept again resends the same
 * request rather than applying twice (contract §10). It is dropped once the
 * backend has answered for good: a success, a 409, a 422, a refusal.
 */
export async function acceptBuild(state: SurveyState, deps: SurveyDeps, dispatch: Dispatch): Promise<void> {
  let build = state.build
  if (state.dirty) {
    const saved = await saveStep(state, null, deps, dispatch)
    if (!saved) return
    // What is accepted must be what the member was shown. Saving the name
    // never changes the decision; if the preview changed anyway, show it.
    if (saved.preview.digest !== state.build.preview.digest) {
      dispatch({
        type: "apply.refused",
        build: saved,
        notice: { tone: "info", text: "Your starting build has changed. Look at it again before you accept it." },
        step: "preview",
      })
      return
    }
    build = saved
  }

  const key = state.applyKey ?? deps.newKey()
  dispatch({ type: "apply.started", key })

  let result: ApplyPortalBuildResult
  try {
    result = await deps.applyPortalBuild({
      revision: build.draft.revision,
      previewDigest: build.preview.digest,
      idempotencyKey: key,
    })
  } catch {
    // The action may or may not have reached the backend: keep the key.
    dispatch({ type: "apply.retryable", key, notice: { tone: "error", text: NO_ANSWER } })
    return
  }

  if (result.ok) {
    dispatch({ type: "apply.done", build: result.build, version: result.version, replayed: result.replayed })
    return
  }
  switch (result.reason) {
    case "revision_conflict":
    case "preview_changed":
    case "idempotency_key_reused":
      dispatch({
        type: "apply.refused",
        build: result.build,
        notice: result.build ? { tone: "info", text: result.message } : unreadNotice(result.message, result.rereadFailure),
        step: "preview",
      })
      return
    case "draft_incomplete": {
      const step = result.missing.map((path) => MISSING_STEP[path]?.step).find(Boolean) ?? "direction"
      dispatch({ type: "apply.incomplete", missing: result.missing, notice: { tone: "error", text: result.message }, step })
      return
    }
    default:
      if (result.idempotencyKey) {
        dispatch({ type: "apply.retryable", key: result.idempotencyKey, notice: failureNotice(result) })
      } else {
        dispatch({ type: "apply.refused", build: null, notice: failureNotice(result), step: state.step })
      }
  }
}
