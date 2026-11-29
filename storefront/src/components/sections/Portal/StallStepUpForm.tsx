"use client"

import { useActionState, useEffect, useRef } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/atoms"
import { openStallTools } from "@/lib/data/portal"
import {
  NO_ANSWER_OUTCOME,
  focusTargetFor,
  stepUpOutcome,
  type StallFormOutcome,
} from "@/lib/portal/stall-outcome"
import { cn } from "@/lib/utils"
import { StallFormOutcomeView } from "./StallFormOutcomeView"
import { fieldOf, focusOn } from "./stall-form"

const NOTICE_ID = "stall-step-up-outcome"

/**
 * "Open stall tools" (plan §3): the member types their password once, and
 * `openStallTools` opens a seller session for their own login on this
 * device, with the address from the backend's context and only for the same
 * login.
 *
 * A React form action, like the application form (stall-form.ts says why):
 * never a GET with the password in the URL. The password goes nowhere but
 * `openStallTools`, is never held in state, and React empties the field when
 * the attempt is over. After a failure, focus goes to the field or the
 * notice.
 */
export const StallStepUpForm = () => {
  const router = useRouter()
  const passwordRef = useRef<HTMLInputElement>(null)
  const noticeRef = useRef<HTMLDivElement>(null)

  const [outcome, action, pending] = useActionState(
    async (_previous: StallFormOutcome | null, formData: FormData): Promise<StallFormOutcome> => {
      let next: StallFormOutcome
      try {
        next = stepUpOutcome(await openStallTools({ password: fieldOf(formData, "password") }))
      } catch {
        next = NO_ANSWER_OUTCOME
      }
      // A session opened here is renewed by the `/user` layout's keeper,
      // which mounts for a same-login session when the layout renders again.
      if (next.refresh) router.refresh()
      return next
    },
    null
  )

  useEffect(() => {
    const target = focusTargetFor(outcome)
    focusOn(target === "password" ? passwordRef.current : target === "notice" ? noticeRef.current : null)
  }, [outcome])

  return <StallStepUpFormView outcome={outcome} pending={pending} action={action} refs={{ password: passwordRef, notice: noticeRef }} />
}

export type StallStepUpFormViewProps = {
  outcome: StallFormOutcome | null
  pending: boolean
  action: (formData: FormData) => void
  refs?: {
    password?: React.Ref<HTMLInputElement>
    notice?: React.Ref<HTMLDivElement>
  }
}

export function StallStepUpFormView({ outcome, pending, action, refs }: StallStepUpFormViewProps) {
  const passwordInvalid = outcome?.invalid === "password"
  return (
    <form action={action} className="flex flex-col gap-4 max-w-md" data-testid="stall-step-up-form">
      <label className="flex flex-col gap-1">
        <span className="label-md">Your password</span>
        <span className="label-sm text-secondary">
          The one you sign in with. Your stall&apos;s tools then stay open on this device for the day.
        </span>
        <input
          ref={refs?.password}
          name="password"
          type="password"
          autoComplete="current-password"
          required
          aria-invalid={passwordInvalid || undefined}
          aria-describedby={passwordInvalid ? NOTICE_ID : undefined}
          className={cn("border rounded-sm p-3 bg-primary", passwordInvalid && "border-negative")}
          data-testid="step-up-password"
        />
      </label>

      {outcome ? <StallFormOutcomeView outcome={outcome} id={NOTICE_ID} focusRef={refs?.notice} /> : null}

      <Button type="submit" loading={pending} disabled={pending} className="py-3 flex justify-center items-center" data-testid="step-up-submit">
        Open stall tools
      </Button>
    </form>
  )
}
