import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import type { StallFormOutcome } from "@/lib/portal/stall-outcome"
import { PortalNotice } from "./PortalNotice"
import { SellerSessionSignOut } from "./SellerSessionSignOut"

/** What the last attempt of a stall form came to, and what to do next. */
export const StallFormOutcomeView = ({ outcome }: { outcome: StallFormOutcome }) => (
  <div className="flex flex-col gap-3">
    <PortalNotice tone={outcome.tone} testId="stall-outcome">
      <p>{outcome.text}</p>
      {outcome.detail ? <p className="mt-1">{outcome.detail}</p> : null}
      {outcome.offer === "open_build" ? (
        <LocalizedClientLink href="/user/build" className="underline">
          Open your build
        </LocalizedClientLink>
      ) : null}
      {outcome.offer === "sign_in" ? (
        <LocalizedClientLink href="/user" className="underline">
          Sign in again
        </LocalizedClientLink>
      ) : null}
    </PortalNotice>
    {outcome.offer === "sign_out_other" ? <SellerSessionSignOut /> : null}
  </div>
)
