import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { VENDOR_PANEL_URL } from "@/const"
import type { ResolvedPortal } from "@/lib/portal/capabilities"
import {
  DESTINATION_HREFS,
  SELLER_INBOX_HREF,
  UNAVAILABLE_SENTENCES,
  formatDay,
} from "@/lib/portal/presentation"
import { StallFacts } from "./StallFacts"

const linkClass = "label-md underline w-fit"
const actionClass = "label-md uppercase border rounded-sm px-4 py-2 w-fit bg-action text-action-on-primary"

/**
 * The "Your stall" card on the `/user` home (contract §9, render rules): the
 * store the login acts for, when it is live, and its first action that is
 * not `unavailable` as an action card, or the reason there is none.
 *
 * - `suggested` (apply), `pending` (the application) and `needs_step_up`
 *   (open stall tools) are action cards that lead to `/user/stall`, where
 *   the form is.
 * - `available` through the seller session: the tools are open on this
 *   device; the in-app orders inbox and the vendor panel are linked.
 * - Nothing to offer: the reason, in a sentence, and for a link that needs
 *   support the backend's own words (`store.message`).
 */
export const StallStatusCard = ({ portal }: { portal: ResolvedPortal }) => {
  const { stall, capabilities } = portal
  const primary = stall.primary
  const submittedOn = formatDay(stall.application?.submittedAt)

  let body: React.ReactNode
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
    body = (
      <>
        <p className="label-md text-secondary">
          Apply to open a stall here. An organizer reviews new stalls, and buying keeps working while you wait.
        </p>
        <LocalizedClientLink href={DESTINATION_HREFS["stall.status"]} className={actionClass}>
          Open your stall
        </LocalizedClientLink>
      </>
    )
  } else if (primary.id === "stall.application") {
    body = (
      <>
        <p className="label-md">
          Your application is with an organizer{submittedOn ? `, sent ${submittedOn}` : ""}.
        </p>
        <p className="label-md text-secondary">Buying keeps working while you wait. You&apos;ll hear back by email.</p>
        <LocalizedClientLink href={DESTINATION_HREFS["stall.status"]} className={linkClass}>
          See your application
        </LocalizedClientLink>
      </>
    )
  } else if (primary.resolution.state === "needs_step_up") {
    body = (
      <>
        <p className="label-md text-secondary">Confirm your password to open your stall&apos;s tools on this device.</p>
        <LocalizedClientLink href={DESTINATION_HREFS["stall.status"]} className={actionClass}>
          Open stall tools
        </LocalizedClientLink>
      </>
    )
  } else {
    body = <p className="label-md text-secondary">Your stall&apos;s tools are open on this device.</p>
  }

  const ordersOpen = capabilities["stall.orders"].state === "available"
  const listingsOpen = capabilities["stall.listings"].state === "available"

  return (
    <div className="flex flex-col gap-3" data-stall-state={primary ? primary.resolution.state : "unavailable"}>
      {stall.store ? <StallFacts store={stall.store} /> : null}
      {body}
      {ordersOpen || listingsOpen ? (
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {ordersOpen ? (
            <LocalizedClientLink href={SELLER_INBOX_HREF} className={linkClass}>
              Orders to fulfil
            </LocalizedClientLink>
          ) : null}
          {listingsOpen ? (
            <LocalizedClientLink href={VENDOR_PANEL_URL} className={linkClass}>
              Listings and settings
            </LocalizedClientLink>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
