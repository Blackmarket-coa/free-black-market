"use client"

import { useEffect, useReducer, useRef, useTransition } from "react"
import { Button } from "@/components/atoms"
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { applyPortalBuild, savePortalDraft } from "@/lib/data/portal"
import {
  appliedDroppedSentence,
  missingSentence,
  playbookLabel,
} from "@/lib/portal/presentation"
import {
  STEP_TITLES,
  SURVEY_STEPS,
  acceptBuild,
  canGoOn,
  displayNameTooLong,
  initialSurveyState,
  isSelling,
  nextStep,
  previousStep,
  saveStep,
  surveyReducer,
  type SurveyAction,
  type SurveyDeps,
  type SurveyState,
} from "@/lib/portal/survey"
import {
  DISPLAY_NAME_MAX,
  GOAL_IDS,
  GOAL_LABELS,
  PLAYBOOK_IDS,
  RESOURCE_KEYS,
  RESOURCE_LABELS,
  SELLING_WITH_IDS,
  SELLING_WITH_LABELS,
  TIME_IDS,
  TIME_LABELS,
  type PlaybookId,
} from "@/lib/portal/survey-vocabulary"
import type { PortalBuild } from "@/lib/portal/types"
import { cn } from "@/lib/utils"
import { BuildPreview } from "./BuildPreview"
import { newIdempotencyKey } from "./idempotency-key"
import { focusOn } from "./stall-form"
import { PortalNotice } from "./PortalNotice"

/**
 * The survey that builds the member's portal (plan §4): your direction,
 * your resources, how you'll take part, the starting build the backend
 * computes from them, then entering the market with an optional name and
 * Accept.
 *
 * Each step saves the draft when the member goes on (`savePortalDraft`), so
 * they can stop anywhere and resume on any device. A save that finds the
 * draft moved on elsewhere reads what the backend has and says so. Accept
 * applies exactly the preview shown, under one idempotency key per action,
 * kept for a retry of that action (lib/portal/survey.ts). What the member
 * chooses or types goes nowhere but those two calls.
 *
 * While a save or an Accept is out, every control of the step is disabled
 * (one fieldset) and the step says it is saving: a choice made meanwhile
 * would otherwise be overwritten by the answer silently, or ride on a key
 * meant for the draft before it (both measured in review).
 *
 * Focus goes to the step's heading when the step changes, and to the
 * notice when something failed.
 */
export const PortalSurvey = ({ build }: { build: PortalBuild }) => {
  const [state, dispatch] = useReducer(surveyReducer, build, initialSurveyState)
  const [busy, startTransition] = useTransition()
  const deps: SurveyDeps = { savePortalDraft, applyPortalBuild, newKey: newIdempotencyKey }
  const headingRef = useRef<HTMLHeadingElement>(null)
  const noticeRef = useRef<HTMLDivElement>(null)
  const shownStep = useRef(state.step)

  useEffect(() => {
    if (shownStep.current === state.step) return
    shownStep.current = state.step
    focusOn(headingRef.current)
  }, [state.step])

  useEffect(() => {
    if (state.notice?.tone === "error") focusOn(noticeRef.current)
  }, [state.notice])

  const run = (work: () => Promise<unknown>) => {
    startTransition(async () => {
      await work()
    })
  }

  return (
    <SurveyView
      state={state}
      busy={busy}
      dispatch={dispatch}
      onNext={() => run(() => saveStep(state, nextStep(state.step), deps, dispatch))}
      onBack={() => {
        const back = previousStep(state.step)
        if (back) dispatch({ type: "step", step: back })
      }}
      onChoosePlaybook={(playbook) => {
        // Saved at once: the preview is the backend's, so a new choice needs a new preview.
        const chosen = surveyReducer(state, { type: "playbook", playbook })
        dispatch({ type: "playbook", playbook })
        run(() => saveStep(chosen, null, deps, dispatch))
      }}
      onAccept={() => run(() => acceptBuild(state, deps, dispatch))}
      headingRef={headingRef}
      noticeRef={noticeRef}
    />
  )
}

export type SurveyViewProps = {
  state: SurveyState
  busy: boolean
  dispatch: (action: SurveyAction) => void
  onNext: () => void
  onBack: () => void
  onChoosePlaybook: (playbook: PlaybookId | null) => void
  onAccept: () => void
  /** The step's heading, which takes focus when the step changes. */
  headingRef?: React.Ref<HTMLHeadingElement>
  /** The notice, which takes focus when something failed. */
  noticeRef?: React.Ref<HTMLDivElement>
}

const optionClass = (selected: boolean) =>
  cn(
    "flex items-center gap-3 border rounded-sm px-3 py-2 cursor-pointer label-md min-w-0",
    selected && "border-primary bg-component-secondary"
  )

/** One choice. Disabled with its step's fieldset while a request is out, never on its own. */
const Option = ({
  type,
  name,
  checked,
  onChange,
  children,
  testId,
}: {
  type: "radio" | "checkbox"
  name: string
  checked: boolean
  onChange: () => void
  children: React.ReactNode
  testId?: string
}) => (
  <label className={optionClass(checked)} data-testid={testId}>
    <input type={type} name={name} checked={checked} onChange={onChange} className="h-4 w-4 shrink-0" />
    <span className="break-words">{children}</span>
  </label>
)

const Legend = ({ children, hint }: { children: React.ReactNode; hint?: string }) => (
  <legend className="mb-2">
    <span className="label-lg block">{children}</span>
    {hint ? <span className="label-md text-secondary block">{hint}</span> : null}
  </legend>
)

const grid = "grid grid-cols-1 sm:grid-cols-2 gap-2"

/** One step of the survey, from its state alone: what the member sees, and the controls that change it. */
export function SurveyView({
  state,
  busy,
  dispatch,
  onNext,
  onBack,
  onChoosePlaybook,
  onAccept,
  headingRef,
  noticeRef,
}: SurveyViewProps) {
  const { answers, step, build, notice } = state
  const index = SURVEY_STEPS.indexOf(step)
  const decision = build.preview.decision
  const selling = isSelling(answers)
  const droppedApplied = build.applied ? appliedDroppedSentence(build.applied.dropped) : null

  if (state.applied) {
    return (
      <section className="flex flex-col gap-4" data-testid="survey-done">
        <h1 className="heading-lg uppercase">Your portal is built</h1>
        {/* The same words for a replay: the member may never have seen the
            first answer (it can be lost on the way back), so "nothing
            changed" would be false to them. */}
        <PortalNotice tone="success">
          {`Version ${state.applied.version} of your build is saved. Your portal now puts what you chose first.`}
        </PortalNotice>
        {droppedApplied ? <PortalNotice tone="info">{droppedApplied}</PortalNotice> : null}
        <LocalizedClientLink href="/user" className="label-md underline w-fit">
          Go to your portal
        </LocalizedClientLink>
      </section>
    )
  }

  let body: React.ReactNode
  switch (step) {
    case "direction": {
      const main = answers.goals?.main
      body = (
        <>
          <fieldset>
            <Legend hint="Choose one. You can change it any time.">What brings you here?</Legend>
            <div className={grid}>
              {GOAL_IDS.map((goal) => (
                <Option
                  key={goal}
                  type="radio"
                  name="goal-main"
                  checked={main === goal}
                  onChange={() => dispatch({ type: "goal.main", goal })}
                  testId={`goal-main-${goal}`}
                >
                  {GOAL_LABELS[goal]}
                </Option>
              ))}
            </div>
          </fieldset>
          {main ? (
            <fieldset>
              <Legend hint="Optional. Choose any.">Anything else?</Legend>
              <div className={grid}>
                {GOAL_IDS.filter((goal) => goal !== main).map((goal) => (
                  <Option
                    key={goal}
                    type="checkbox"
                    name="goal-other"
                    checked={(answers.goals?.others ?? []).includes(goal)}
                    onChange={() => dispatch({ type: "goal.other", goal })}
                    testId={`goal-other-${goal}`}
                  >
                    {GOAL_LABELS[goal]}
                  </Option>
                ))}
              </div>
            </fieldset>
          ) : null}
        </>
      )
      break
    }
    case "resources": {
      const selected = answers.resources?.selected ?? []
      const unsure = answers.resources?.unsure === true
      const noneYet = answers.resources !== undefined && selected.length === 0 && !unsure
      body = (
        <fieldset>
          <Legend hint="Choose any. None yet, or not sure, is a fine answer.">What do you have to work with?</Legend>
          <div className={grid}>
            {RESOURCE_KEYS.map((key) => (
              <Option
                key={key}
                type="checkbox"
                name="resource"
                checked={selected.includes(key)}
                onChange={() => dispatch({ type: "resource", resource: key })}
                testId={`resource-${key}`}
              >
                {RESOURCE_LABELS[key]}
              </Option>
            ))}
            <Option
              type="checkbox"
              name="resources-none"
              checked={noneYet}
              onChange={() => dispatch({ type: "resources.none" })}
              testId="resources-none"
            >
              None yet
            </Option>
            <Option
              type="checkbox"
              name="resources-unsure"
              checked={unsure}
              onChange={() => dispatch({ type: "resources.unsure" })}
              testId="resources-unsure"
            >
              Not sure yet
            </Option>
          </div>
        </fieldset>
      )
      break
    }
    case "participation":
      body = (
        <>
          <fieldset>
            <Legend>How much time do you have for this?</Legend>
            <div className={grid}>
              {TIME_IDS.map((time) => (
                <Option
                  key={time}
                  type="radio"
                  name="time"
                  checked={answers.participation?.time === time}
                  onChange={() => dispatch({ type: "time", time })}
                  testId={`time-${time}`}
                >
                  {TIME_LABELS[time]}
                </Option>
              ))}
            </div>
          </fieldset>
          {selling ? (
            <fieldset>
              <Legend>Will you sell on your own or with other people?</Legend>
              <div className={grid}>
                {SELLING_WITH_IDS.map((id) => (
                  <Option
                    key={id}
                    type="radio"
                    name="selling-with"
                    checked={answers.participation?.selling_with === id}
                    onChange={() => dispatch({ type: "selling_with", with: id })}
                    testId={`selling-with-${id}`}
                  >
                    {SELLING_WITH_LABELS[id]}
                  </Option>
                ))}
              </div>
            </fieldset>
          ) : null}
        </>
      )
      break
    case "preview": {
      const stall = decision.stall
      const ordered: PlaybookId[] = stall
        ? [
            stall.recommended_playbook,
            ...stall.alternatives,
            ...PLAYBOOK_IDS.filter((id) => id !== stall.recommended_playbook && !stall.alternatives.includes(id)),
          ]
        : []
      const chosen = answers.stall?.playbook ?? stall?.recommended_playbook
      body = (
        <>
          <BuildPreview decision={decision} />
          {stall ? (
            <fieldset>
              <Legend hint="Suggested from what you have. Choose another if it fits you better.">
                The kind of stall
              </Legend>
              <div className={grid}>
                {ordered.map((id) => (
                  <Option
                    key={id}
                    type="radio"
                    name="playbook"
                    checked={chosen === id}
                    onChange={() => onChoosePlaybook(id === stall.recommended_playbook ? null : id)}
                    testId={`playbook-${id}`}
                  >
                    {playbookLabel(id)}
                    {id === stall.recommended_playbook ? " (suggested)" : ""}
                  </Option>
                ))}
              </div>
            </fieldset>
          ) : null}
        </>
      )
      break
    }
    case "enter": {
      const tooLong = displayNameTooLong(answers.display_name)
      body = (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 max-w-md">
            <span className="label-lg">A name for the market</span>
            <span className="label-md text-secondary">
              Optional, up to {DISPLAY_NAME_MAX} characters. Only you see it for now.
            </span>
            <input
              name="display_name"
              type="text"
              autoComplete="off"
              value={answers.display_name ?? ""}
              onChange={(event) => dispatch({ type: "display_name", value: event.target.value })}
              aria-invalid={tooLong || undefined}
              aria-describedby={tooLong ? "display-name-error" : undefined}
              className={cn("border rounded-sm p-3 bg-primary", tooLong && "border-negative")}
              data-testid="display-name"
            />
            {tooLong ? (
              <span id="display-name-error" className="label-sm text-negative" data-testid="display-name-error">
                At most {DISPLAY_NAME_MAX} characters.
              </span>
            ) : null}
          </label>
          <p className="label-md text-secondary">
            Accepting saves this build as your portal. It buys nothing and opens nothing:
            {decision.stall ? " opening your stall is its own step, which an organizer reviews." : " the market and your orders come first."}
          </p>
        </div>
      )
      break
    }
  }

  const next = nextStep(step)
  const back = previousStep(step)

  return (
    <section className="flex flex-col gap-5" data-testid="portal-survey" data-step={step} aria-busy={busy || undefined}>
      <header className="flex flex-col gap-1">
        <h1 className="heading-lg uppercase">{build.applied ? "Change your build" : "Build your portal"}</h1>
        <p className="label-md text-secondary" data-testid="survey-progress">
          Step {index + 1} of {SURVEY_STEPS.length}: {STEP_TITLES[step]}
        </p>
      </header>

      {notice ? (
        <PortalNotice tone={notice.tone} testId="survey-notice" focusRef={noticeRef}>
          <p>{notice.text}</p>
          {notice.signIn ? (
            <LocalizedClientLink href="/user" className="underline">
              Sign in again
            </LocalizedClientLink>
          ) : null}
          {notice.reload ? (
            <a href="" className="underline" data-testid="survey-reload">
              Load this page again
            </a>
          ) : null}
        </PortalNotice>
      ) : null}
      {state.missing.length > 0 ? (
        <PortalNotice tone="error" testId="survey-missing">
          <ul>
            {state.missing.map((path) => (
              <li key={path}>{missingSentence(path)}</li>
            ))}
          </ul>
        </PortalNotice>
      ) : null}
      {droppedApplied && step === "preview" ? <PortalNotice tone="info">{droppedApplied}</PortalNotice> : null}

      <h2 ref={headingRef} tabIndex={-1} className="heading-sm uppercase focus:outline-none" data-testid="survey-step-heading">
        {STEP_TITLES[step]}
      </h2>
      {/* Every control of the step, disabled together while a request is out. */}
      <fieldset
        disabled={busy}
        className="flex flex-col gap-5 min-w-0 border-0 p-0 m-0 disabled:opacity-60"
        data-testid="survey-step-fields"
      >
        {body}
      </fieldset>
      {busy ? (
        <p role="status" className="label-md text-secondary" data-testid="survey-saving">
          Saving…
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3 pt-2">
        {back ? (
          <Button type="button" variant="text" onClick={onBack} disabled={busy}>
            Back
          </Button>
        ) : null}
        {next ? (
          <Button type="button" onClick={onNext} disabled={busy || !canGoOn(state)} loading={busy} data-testid="survey-next">
            Next
          </Button>
        ) : (
          <Button type="button" onClick={onAccept} disabled={busy || !canGoOn(state)} loading={busy} data-testid="survey-accept">
            {state.applyKey ? "Try again" : "Accept and enter the market"}
          </Button>
        )}
        <LocalizedClientLink href="/user" className="label-md underline">
          Leave for now
        </LocalizedClientLink>
      </div>
    </section>
  )
}
