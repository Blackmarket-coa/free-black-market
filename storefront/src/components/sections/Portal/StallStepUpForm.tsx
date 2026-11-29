"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/atoms"
import { openStallTools } from "@/lib/data/portal"
import { NO_ANSWER_OUTCOME, stepUpOutcome, type StallFormOutcome } from "@/lib/portal/stall-outcome"
import { cn } from "@/lib/utils"
import { StallFormOutcomeView } from "./StallFormOutcomeView"
import { clearPassword, readField, type FormLike } from "./stall-form"

/**
 * "Open stall tools" (plan §3): the member types their password once, and
 * `openStallTools` opens a seller session for their own login on this
 * device, with the address from the backend's context and only for the same
 * login. The password is read from the form when it is sent, the field is
 * emptied at once, and it goes nowhere but `openStallTools`.
 */
export const StallStepUpForm = () => {
  const router = useRouter()
  const [outcome, setOutcome] = useState<StallFormOutcome | null>(null)
  const [pending, startTransition] = useTransition()

  const onSubmit = (event: { preventDefault: () => void; currentTarget: FormLike }) => {
    event.preventDefault()
    const form = event.currentTarget
    const password = readField(form, "password")
    clearPassword(form)
    startTransition(async () => {
      let next: StallFormOutcome
      try {
        next = stepUpOutcome(await openStallTools({ password }))
      } catch {
        next = NO_ANSWER_OUTCOME
      }
      setOutcome(next)
      // A session opened here is renewed by the `/user` layout's keeper,
      // which mounts for a same-login session when the layout renders again.
      if (next.refresh) router.refresh()
    })
  }

  return <StallStepUpFormView outcome={outcome} pending={pending} onSubmit={onSubmit} />
}

export type StallStepUpFormViewProps = {
  outcome: StallFormOutcome | null
  pending: boolean
  onSubmit: (event: { preventDefault: () => void; currentTarget: FormLike }) => void
}

export function StallStepUpFormView({ outcome, pending, onSubmit }: StallStepUpFormViewProps) {
  const passwordInvalid = outcome?.invalid === "password"
  return (
    <form
      onSubmit={(event) => onSubmit(event as unknown as Parameters<typeof onSubmit>[0])}
      className="flex flex-col gap-4 max-w-md"
      data-testid="stall-step-up-form"
    >
      <label className="flex flex-col gap-1">
        <span className="label-md">Your password</span>
        <span className="label-sm text-secondary">
          The one you sign in with. Your stall&apos;s tools then stay open on this device for the day.
        </span>
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          required
          aria-invalid={passwordInvalid || undefined}
          className={cn("border rounded-sm p-3 bg-primary", passwordInvalid && "border-negative")}
          data-testid="step-up-password"
        />
      </label>

      {outcome ? <StallFormOutcomeView outcome={outcome} /> : null}

      <Button type="submit" loading={pending} disabled={pending} className="py-3 flex justify-center items-center" data-testid="step-up-submit">
        Open stall tools
      </Button>
    </form>
  )
}
