import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import type { CapabilityResolution, ResolvedPortal } from "@/lib/portal/capabilities"
import {
  DESTINATION_BLURBS,
  DESTINATION_HREFS,
  UNAVAILABLE_SENTENCES,
  capabilityLabel,
  formatDay,
  isDestinationId,
  type DestinationId,
} from "@/lib/portal/presentation"
import type { CapabilityId } from "@/lib/portal/survey-vocabulary"
import type { PortalBuild } from "@/lib/portal/types"
import { cn } from "@/lib/utils"
import { MessagesSummary } from "./MessagesSummary"
import { StallStatusCard } from "./StallStatusCard"

/** A count read from the backend for a destination's card, or the fact that it could not be read. */
export type LiveCount = { ok: true; count: number; latestAt?: string | null } | { ok: false }

/** The live data the home's cards show. Each is read on its own; one failing touches no other. */
export type HomeLiveData = {
  orders: LiveCount
  wishlist: LiveCount
}

export type DestinationEntry = { id: CapabilityId; resolution: CapabilityResolution }

const LINK_WORDS: Record<DestinationId, string> = {
  "market.browse": "Go to the market",
  "exchanges.buying": "See your orders",
  messages: "Open messages",
  wishlist: "See your wishlist",
  build: "Change your build",
  "stall.status": "Your stall",
}

const linkClass = "label-md underline w-fit"

/** One destination's card: its name, its live line or honest empty state, and where it goes. */
function DestinationCard({
  entry,
  portal,
  build,
  buildFailed,
  live,
}: {
  entry: DestinationEntry
  portal: ResolvedPortal | null
  build: PortalBuild | null
  buildFailed: boolean
  live: HomeLiveData
}) {
  const { id, resolution } = entry
  if (!isDestinationId(id)) return null
  const unavailable = resolution.state === "unavailable"

  let body: React.ReactNode = null
  let link: React.ReactNode = (
    <LocalizedClientLink href={DESTINATION_HREFS[id]} className={linkClass}>
      {LINK_WORDS[id]}
    </LocalizedClientLink>
  )

  if (resolution.state === "unavailable") {
    // Shown only because the build listed it (the resolver hides the rest).
    body = <p className="label-md text-secondary">{UNAVAILABLE_SENTENCES[resolution.reason]}</p>
    link = null
  } else if (id === "exchanges.buying") {
    const orders = live.orders
    const latest = orders.ok ? formatDay(orders.latestAt) : null
    body = (
      <p className="label-md text-secondary">
        {!orders.ok
          ? "We couldn't load your orders just now. They are all still on your orders page."
          : orders.count === 0
            ? "No orders yet. What you buy shows up here."
            : latest
              ? `Your latest order was placed on ${latest}.`
              : "Your orders are on your orders page."}
      </p>
    )
  } else if (id === "wishlist") {
    const saved = live.wishlist
    body = (
      <p className="label-md text-secondary">
        {!saved.ok
          ? "We couldn't load your wishlist just now."
          : saved.count === 0
            ? "Nothing saved yet."
            : `${saved.count} saved.`}
      </p>
    )
  } else if (id === "messages") {
    body = <MessagesSummary />
  } else if (id === "build") {
    const applied = build?.applied ?? null
    const on = formatDay(applied?.applied_at)
    body = (
      <p className="label-md text-secondary">
        {buildFailed
          ? "We couldn't load your build just now."
          : applied
            ? `Applied${on ? ` on ${on}` : ""}. Change it any time: rebuilding keeps your orders, messages and stall as they are.`
            : "Not built yet. Answer a few questions to put what you came for first."}
      </p>
    )
    if (!buildFailed && !applied) {
      link = (
        <LocalizedClientLink href={DESTINATION_HREFS.build} className={linkClass}>
          Build your portal
        </LocalizedClientLink>
      )
    }
  } else if (id === "stall.status" && portal) {
    body = <StallStatusCard portal={portal} />
    link = null
  } else {
    body = <p className="label-md text-secondary">{DESTINATION_BLURBS[id]}</p>
  }

  return (
    <li
      data-capability={id}
      data-state={resolution.state}
      className={cn(
        "border rounded-sm p-4 flex flex-col gap-2 min-w-0",
        id === "stall.status" && "lg:col-span-2",
        unavailable && "bg-component-secondary"
      )}
    >
      <h2 className="heading-sm uppercase">{capabilityLabel(id)}</h2>
      {body}
      {link}
    </li>
  )
}

/**
 * The `/user` home's destinations, in the order given: the resolver's
 * (`portal.destinations`, the applied build's order), or, when the context
 * could not be read, the ones that never depend on it. Then what the build
 * names for later.
 */
export const PortalDestinations = ({
  destinations,
  later,
  portal,
  build,
  buildFailed,
  live,
}: {
  destinations: DestinationEntry[]
  later: DestinationEntry[]
  portal: ResolvedPortal | null
  build: PortalBuild | null
  buildFailed: boolean
  live: HomeLiveData
}) => (
  <div className="flex flex-col gap-6">
    <ul className="grid grid-cols-1 lg:grid-cols-2 gap-4" data-testid="portal-destinations">
      {destinations.map((entry) => (
        <DestinationCard
          key={entry.id}
          entry={entry}
          portal={portal}
          build={build}
          buildFailed={buildFailed}
          live={live}
        />
      ))}
    </ul>
    {later.length > 0 ? (
      <section className="flex flex-col gap-2" data-testid="portal-later">
        <h2 className="heading-sm uppercase">Coming later</h2>
        <ul className="flex flex-col gap-2">
          {later.map((entry) => (
            <li key={entry.id} data-capability={entry.id} data-state={entry.resolution.state} className="label-md">
              <span className="font-semibold">{capabilityLabel(entry.id)}.</span>{" "}
              <span className="text-secondary">{UNAVAILABLE_SENTENCES.later}</span>
            </li>
          ))}
        </ul>
      </section>
    ) : null}
  </div>
)
