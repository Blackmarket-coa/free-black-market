import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import type { StallFormOutcome } from "@/lib/portal/stall-outcome"
import { PortalNotice } from "./PortalNotice"
import { SellerSessionSignOut } from "./SellerSessionSignOut"

/**
 * What the last attempt of a stall form came to, and what to do next. `id`
 * is what a marked field's `aria-describedby` names; `focusRef` is where the
 * form moves focus after a failure with no field to mark.
 */
export const StallFormOutcomeView = ({
  outcome,
  id,
  focusRef,
}: {
  outcome: StallFormOutcome
  id: string
  focusRef?: React.Ref<HTMLDivElement>
}) => (
  <div className="flex flex-col gap-3">
    <PortalNotice tone={outcome.tone} testId="stall-outcome" id={id} focusRef={focusRef}>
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
