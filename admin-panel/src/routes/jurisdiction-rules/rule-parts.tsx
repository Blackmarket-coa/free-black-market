import type { ReactNode } from "react"
import { useEffect, useRef, useState } from "react"

import { Badge, Text } from "@medusajs/ui"

import type { CoverageStatus, RuleStanding } from "@custom-types/jurisdiction-rule"
import {
  COVERAGE_COLORS,
  COVERAGE_LABELS,
  STANDING_COLORS,
  STANDING_LABELS,
  UNREADABLE_RESPONSE,
  singleFlight,
} from "@routes/jurisdiction-rules/rule-review"
import type { RuleActionOutcome } from "@routes/jurisdiction-rules/rule-review"

/** Pieces both Jurisdiction rules screens use. */

export const linkClass = "text-ui-fg-interactive hover:text-ui-fg-interactive-hover"

export const StandingBadge = ({ standing }: { standing: RuleStanding }) => (
  <Badge size="2xsmall" color={STANDING_COLORS[standing]}>
    {STANDING_LABELS[standing]}
  </Badge>
)

export const CoverageBadge = ({ status }: { status: CoverageStatus }) => (
  <Badge size="2xsmall" color={COVERAGE_COLORS[status]}>
    {COVERAGE_LABELS[status]}
  </Badge>
)

export const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid grid-cols-[180px_1fr] gap-x-4 py-1">
    <Text size="small" className="text-ui-fg-subtle">
      {label}
    </Text>
    <div className="text-ui-fg-base txt-small min-w-0 break-words">{children}</div>
  </div>
)

/** A list of reasons the screen will not send a request yet. */
export const Problems = ({ problems, id }: { problems: string[]; id?: string }) =>
  problems.length === 0 ? null : (
    <ul id={id} className="text-ui-fg-subtle txt-small flex list-disc flex-col gap-0.5 pl-5">
      {problems.map((p) => (
        <li key={p}>{p}</li>
      ))}
    </ul>
  )

/**
 * A ref that scrolls its element into view whenever `key` changes. A notice
 * that answers a click must be seen where the click was, not above the fold
 * it was clicked from.
 */
export function useScrollIntoView<T extends HTMLElement = HTMLDivElement>(key: unknown) {
  const ref = useRef<T>(null)
  useEffect(() => {
    // "nearest": just into view. Centring one notice could push another one,
    // shown above it at the same time, off the top of the screen.
    ref.current?.scrollIntoView?.({ block: "nearest" })
  }, [key])

  return ref
}

/**
 * What the last action on this page did. A refusal shows the backend's own
 * message, verbatim, with any reasons it listed; it never reads as success.
 * An outcome the screen cannot know says so, and what to check.
 */
export const ActionNotice = ({ outcome, onDismiss }: { outcome: RuleActionOutcome; onDismiss?: () => void }) => {
  const ref = useScrollIntoView(outcome)
  const dismiss = onDismiss ? (
    <button type="button" className={`${linkClass} txt-small mt-2`} onClick={onDismiss}>
      Dismiss
    </button>
  ) : null

  if (outcome.ok) {
    return (
      <div ref={ref} role="status" data-outcome="success" className="border-ui-tag-green-border bg-ui-tag-green-bg rounded-md border px-4 py-3">
        <Text size="small" weight="plus" className="text-ui-tag-green-text">
          {outcome.title}
        </Text>
        {outcome.detail && (
          <Text size="small" className="text-ui-fg-base mt-1">
            {outcome.detail}
          </Text>
        )}
        {dismiss}
      </div>
    )
  }

  return (
    <div
      ref={ref}
      role="alert"
      data-outcome={outcome.unknown ? "unknown" : "refused"}
      className={
        outcome.unknown
          ? "border-ui-tag-orange-border bg-ui-tag-orange-bg rounded-md border px-4 py-3"
          : "border-ui-tag-red-border bg-ui-tag-red-bg rounded-md border px-4 py-3"
      }
    >
      <Text size="small" weight="plus" className={outcome.unknown ? "text-ui-tag-orange-text" : "text-ui-fg-error"}>
        {outcome.title}
      </Text>
      <Text size="small" className="text-ui-fg-base mt-1 whitespace-pre-wrap" data-testid="refusal-message">
        {outcome.message}
      </Text>
      {outcome.errors.length > 0 && (
        <ul className="text-ui-fg-base txt-small mt-1 flex list-disc flex-col gap-0.5 pl-5">
          {outcome.errors.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {outcome.advice && (
        <Text size="small" className="text-ui-fg-base mt-2">
          {outcome.advice}
        </Text>
      )}
      <Text size="xsmall" className="text-ui-fg-subtle mt-1">
        {outcome.status
          ? `HTTP ${outcome.status}`
          : outcome.type === UNREADABLE_RESPONSE
            ? "An answer came back that could not be read"
            : "No response from the server"}
        {outcome.type ? ` · ${outcome.type}` : ""}
      </Text>
      {dismiss}
    </div>
  )
}

/**
 * `singleFlight` for a component: the same guarded function for the life of
 * the component, always running the latest `action`. A second call while the
 * first is still running does nothing.
 */
export function useSingleFlight<A extends unknown[]>(action: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  const latest = useRef(action)
  latest.current = action
  const [guarded] = useState(() => singleFlight((...args: A) => latest.current(...args)))

  return guarded
}
