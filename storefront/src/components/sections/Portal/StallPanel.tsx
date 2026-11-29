import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { VENDOR_PANEL_URL } from "@/const"
import type { ResolvedPortal } from "@/lib/portal/capabilities"
import {
  SELLER_INBOX_HREF,
  UNAVAILABLE_SENTENCES,
  appliedDroppedSentence,
  formatDay,
  playbookLabel,
} from "@/lib/portal/presentation"
import type { PortalBuild } from "@/lib/portal/types"
import { PortalNotice } from "./PortalNotice"
import { SellerSessionSignOut } from "./SellerSessionSignOut"
import { StallApplyForm } from "./StallApplyForm"
import { StallFacts } from "./StallFacts"
import { StallStepUpForm } from "./StallStepUpForm"

export type StallPanelProps = {
  /** What the resolver made of the context; null when the context could not be read. */
  portal: ResolvedPortal | null
  contextNotice: string | null
  /** The build as read, for what an application would carry; null when it was not. */
  build: PortalBuild | null
  buildFailed: boolean
  /** The customer's own name, to start the application's "your name" with. */
  memberName: string
}

/** What an application filed now would carry from the build (contract §10, Q6). */
function FilingSummary({ build, buildFailed }: { build: PortalBuild | null; buildFailed: boolean }) {
  if (buildFailed) {
    return (
      <p className="label-md text-secondary">
        We couldn&apos;t load your build just now, so it is not known yet what your application would carry.
      </p>
    )
  }
  const stall = build?.applied?.decision.stall ?? null
  if (!stall) {
    return (
      <p className="label-md text-secondary">
        Your build isn&apos;t about selling yet, so your application starts as a general Stall.{" "}
        <LocalizedClientLink href="/user/build" className="underline">
          Build your portal first
        </LocalizedClientLink>{" "}
        if you&apos;d like it to start from what you have.
      </p>
    )
  }
  const others = stall.roles.filter((role) => role !== stall.playbook)
  return (
    <p className="label-md text-secondary" data-testid="filing-summary">
      Your application carries your build: a {playbookLabel(stall.playbook)} stall
      {others.length > 0 ? `, also working as ${others.map(playbookLabel).join(" and ")}` : ""}.
    </p>
  )
}

/**
 * `/user/stall` (plan §6): the store the login acts for and its one next
 * step, as the resolver puts it.
 *
 * - `suggested` (apply): the application form.
 * - `pending`: the application is with an organizer.
 * - `needs_step_up`: the password form that opens the stall's tools.
 * - `available`: the tools are open; the in-app orders inbox and the vendor
 *   panel are linked.
 * - nothing to offer: the reason, in a sentence.
 *
 * Another account's seller session on this device is ignored for all of it,
 * and offered a sign-out.
 */
export const StallPanel = ({ portal, contextNotice, build, buildFailed, memberName }: StallPanelProps) => {
  if (!portal) {
    return (
      <section className="flex flex-col gap-4" data-testid="stall-panel">
        <h1 className="heading-lg uppercase">Your stall</h1>
        <PortalNotice tone="error" testId="context-notice">
          {contextNotice}
        </PortalNotice>
        <div className="flex flex-wrap gap-4">
          <LocalizedClientLink href="/user/stall" className="label-md underline">
            Try again
          </LocalizedClientLink>
          <LocalizedClientLink href="/user/orders" className="label-md underline">
            Your orders
          </LocalizedClientLink>
        </div>
      </section>
    )
  }

  const { stall, capabilities } = portal
  const primary = stall.primary
  const submittedOn = formatDay(stall.application?.submittedAt)
  const dropped = build?.applied ? appliedDroppedSentence(build.applied.dropped) : null

  let body: React.ReactNode
  let state = "unavailable"
  if (!primary) {
    body = (
      <>
        {stall.message ? <p className="label-md">{stall.message}</p> : null}
        <p className="label-md text-secondary" data-testid="stall-reason">
          {UNAVAILABLE_SENTENCES[stall.reason ?? "not_linked"]}
        </p>
      </>
    )
  } else if (primary.id === "stall.apply") {
    state = "suggested"
    body = (
      <>
        <p className="label-md">
          Apply to open a stall here. An organizer reviews every new stall; buying keeps working while you wait.
        </p>
        <FilingSummary build={build} buildFailed={buildFailed} />
        {dropped ? <PortalNotice tone="info">{dropped}</PortalNotice> : null}
        <StallApplyForm memberName={memberName} />
      </>
    )
  } else if (primary.id === "stall.application") {
    state = "pending"
    body = (
      <>
        <p className="label-md">
          Your application is with an organizer{submittedOn ? `, sent ${submittedOn}` : ""}.
        </p>
        <p className="label-md text-secondary">
          Buying keeps working while you wait. You&apos;ll hear back by email, and once your stall is approved its
          tools open from here.
        </p>
      </>
    )
  } else if (primary.resolution.state === "needs_step_up") {
    state = "needs_step_up"
    body = (
      <>
        <p className="label-md">Confirm your password to open your stall&apos;s tools on this device.</p>
        <StallStepUpForm />
      </>
    )
  } else {
    state = "available"
    body = <p className="label-md">Your stall&apos;s tools are open on this device.</p>
  }

  return (
    <section className="flex flex-col gap-4" data-testid="stall-panel" data-state={state}>
      <h1 className="heading-lg uppercase">Your stall</h1>
      {stall.otherSellerSession ? <SellerSessionSignOut /> : null}
      {stall.store ? <StallFacts store={stall.store} /> : null}
      {body}
      {capabilities["stall.orders"].state === "available" || capabilities["stall.listings"].state === "available" ? (
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {capabilities["stall.orders"].state === "available" ? (
            <LocalizedClientLink href={SELLER_INBOX_HREF} className="label-md underline">
              Orders to fulfil
            </LocalizedClientLink>
          ) : null}
          {capabilities["stall.listings"].state === "available" ? (
            <LocalizedClientLink href={VENDOR_PANEL_URL} className="label-md underline">
              Listings and settings
            </LocalizedClientLink>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
