import { UserNavigation } from "@/components/molecules/UserNavigation/UserNavigation"
import type { ResolvedPortal } from "@/lib/portal/capabilities"
import { appliedDroppedSentence, destinationsWithoutContext, type DestinationId } from "@/lib/portal/presentation"
import { AVAILABLE_VIA, CAPABILITIES, type AvailableVia } from "@/lib/portal/survey-vocabulary"
import type { PortalBuild } from "@/lib/portal/types"
import { CharacterCard } from "./CharacterCard"
import { PortalDestinations, type DestinationEntry, type HomeLiveData } from "./PortalDestinations"
import { PortalNotice } from "./PortalNotice"
import { PortalSignOutButton } from "./PortalSignOutButton"
import { SellerSessionSignOut } from "./SellerSessionSignOut"

/** How each destination listed without the context is reached (contract §9, rows 2 and 3). */
const VIA_WITHOUT_CONTEXT: Record<DestinationId, AvailableVia> = {
  "market.browse": AVAILABLE_VIA[0],
  "exchanges.buying": "customer",
  messages: "customer",
  wishlist: "customer",
  build: "customer",
  "stall.status": "customer",
}

export type PortalHomeProps = {
  /** The customer's first name, as today's `/user` greets them. */
  greetingName: string | null
  /**
   * What the resolver made of the portal context. Null when the context
   * could not be read: the home then lists only what never depends on it,
   * with `contextNotice` above.
   */
  portal: ResolvedPortal | null
  contextNotice: string | null
  /**
   * The context answered that the session is over (401): the notice then
   * offers a way to sign in again, by ending this session first. In a page
   * render the data layer cannot clear the cookie itself.
   */
  contextSignedOut?: boolean
  /** The build as read; null when it was not. */
  build: PortalBuild | null
  /** Set when the build could not be read. */
  buildNotice: string | null
  live: HomeLiveData
}

/**
 * The configured `/user` home (plan §5, contract §9 render rules), in the
 * compact view: who the portal is for, then its destinations in the order
 * the applied build set, each with live data or an honest empty state, the
 * stall card among them, and what the build has for later.
 *
 * Buying, orders, messages and settings never depend on the portal: when the
 * context could not be read, those still render, with a notice, and nothing
 * is said about the stall. Nothing here offers a purchase or an upgrade, and
 * there is no XP.
 */
export const PortalHome = ({
  greetingName,
  portal,
  contextNotice,
  contextSignedOut = false,
  build,
  buildNotice,
  live,
}: PortalHomeProps) => {
  const destinations: DestinationEntry[] = portal
    ? portal.destinations
    : destinationsWithoutContext(build?.applied?.decision ?? null).map((id) => ({
        id,
        resolution: { state: "available", via: VIA_WITHOUT_CONTEXT[id] },
      }))
  // What the build has for later is `unavailable` / `later` whatever the
  // context says (contract §9, last row), so it is listed either way.
  const later: DestinationEntry[] =
    portal?.later ??
    (build?.applied?.decision.later ?? [])
      .filter((id, index, all) => CAPABILITIES[id]?.kind === "later" && all.indexOf(id) === index)
      .map((id) => ({ id, resolution: { state: "unavailable", reason: "later" } }))
  const dropped = build?.applied ? appliedDroppedSentence(build.applied.dropped) : null

  return (
    <main className="container">
      <div className="grid grid-cols-1 md:grid-cols-4 mt-6 gap-5 md:gap-8">
        <UserNavigation />
        <div className="md:col-span-3 flex flex-col gap-6 min-w-0">
          <CharacterCard greetingName={greetingName} build={build} buildFailed={buildNotice !== null} />
          {contextNotice ? (
            <PortalNotice tone="error" testId="context-notice">
              <p>{contextNotice}</p>
              {contextSignedOut ? (
                <PortalSignOutButton label="Sign out, then sign in again" className="px-0 normal-case underline" />
              ) : null}
            </PortalNotice>
          ) : null}
          {buildNotice ? (
            <PortalNotice tone="error" testId="build-notice">
              {buildNotice}
            </PortalNotice>
          ) : null}
          {dropped ? (
            <PortalNotice tone="info" testId="applied-dropped">
              {dropped}
            </PortalNotice>
          ) : null}
          {portal?.stall.otherSellerSession ? <SellerSessionSignOut /> : null}
          <PortalDestinations
            destinations={destinations}
            later={later}
            portal={portal}
            build={build}
            buildFailed={buildNotice !== null}
            live={live}
          />
        </div>
      </div>
    </main>
  )
}
