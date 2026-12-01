import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { DESTINATION_HREFS, formatDay, playbookLabel } from "@/lib/portal/presentation"
import type { PortalBuild } from "@/lib/portal/types"

/**
 * Who this portal is for, and what it was built from: the member's name (or
 * the name they chose for the market), and a line about their applied build.
 * Compact view (owner's answer 2). No XP, levels or points (owner's answer 6),
 * and nothing to buy.
 */
export const CharacterCard = ({
  greetingName,
  build,
  buildFailed,
}: {
  /** The customer's first name, as today's `/user` greets them. */
  greetingName: string | null
  /** The build as the backend answered it; null when it was not read. */
  build: PortalBuild | null
  /** The build could not be read: say nothing about it rather than "not built yet". */
  buildFailed: boolean
}) => {
  const applied = build?.applied ?? null
  const marketName = applied?.answers.display_name ?? null
  const stall = applied?.decision.stall ?? null
  const appliedOn = formatDay(applied?.applied_at)

  let summary: string
  if (buildFailed) {
    summary = "Your portal is shown with its starting places for now."
  } else if (!applied) {
    summary = "Answer a few questions and your portal puts what you came here for first."
  } else if (stall) {
    summary = `Built from your answers${appliedOn ? ` on ${appliedOn}` : ""}, around buying and a ${playbookLabel(stall.playbook)} stall.`
  } else {
    summary = `Built from your answers${appliedOn ? ` on ${appliedOn}` : ""}, around the market and your orders.`
  }

  return (
    <section className="border rounded-sm p-4 flex flex-col gap-2" data-testid="character-card">
      <p className="label-sm text-secondary uppercase">Your portal</p>
      <h1 className="heading-lg uppercase break-words">{greetingName ? `Welcome ${greetingName}` : "Welcome"}</h1>
      {marketName ? (
        <p className="label-md">
          In the market you go by <span className="font-semibold">{marketName}</span>.
        </p>
      ) : null}
      <p className="label-md text-secondary">{summary}</p>
      {buildFailed ? null : (
        <LocalizedClientLink href={DESTINATION_HREFS.build} className="label-md underline w-fit">
          {applied ? "Change your build" : "Build your portal"}
        </LocalizedClientLink>
      )}
    </section>
  )
}
