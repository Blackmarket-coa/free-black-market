"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/atoms"
import { applyToSell } from "@/lib/data/portal"
import { NO_ANSWER_OUTCOME, applyOutcome, type StallFormOutcome } from "@/lib/portal/stall-outcome"
import { cn } from "@/lib/utils"
import { StallFormOutcomeView } from "./StallFormOutcomeView"
import { clearPassword, readField, type FormLike } from "./stall-form"

/**
 * "Open your stall": the application form (plan §6). The member gives a
 * stall name, their name and their password; `applyToSell` signs in with the
 * login's own address, files one application and keeps no token.
 *
 * The password is never held in React state: it is read from the form when
 * it is sent and the field is emptied at once. Nothing typed here goes
 * anywhere but `applyToSell`.
 */
export const StallApplyForm = ({ memberName }: { memberName: string }) => {
  const router = useRouter()
  const [outcome, setOutcome] = useState<StallFormOutcome | null>(null)
  const [pending, startTransition] = useTransition()

  const onSubmit = (event: { preventDefault: () => void; currentTarget: FormLike }) => {
    event.preventDefault()
    const form = event.currentTarget
    const input = {
      storeName: readField(form, "store_name"),
      memberName: readField(form, "member_name"),
      password: readField(form, "password"),
    }
    clearPassword(form)
    startTransition(async () => {
      let next: StallFormOutcome
      try {
        next = applyOutcome(await applyToSell(input))
      } catch {
        next = NO_ANSWER_OUTCOME
      }
      setOutcome(next)
      if (next.refresh) router.refresh()
    })
  }

  return <StallApplyFormView outcome={outcome} pending={pending} memberName={memberName} onSubmit={onSubmit} />
}

export type StallApplyFormViewProps = {
  outcome: StallFormOutcome | null
  pending: boolean
  memberName: string
  onSubmit: (event: { preventDefault: () => void; currentTarget: FormLike }) => void
}

const fieldClass = (invalid: boolean) => cn("border rounded-sm p-3 bg-primary", invalid && "border-negative")

export function StallApplyFormView({ outcome, pending, memberName, onSubmit }: StallApplyFormViewProps) {
  const nameInvalid = outcome?.invalid === "storeName"
  const passwordInvalid = outcome?.invalid === "password"
  return (
    <form
      onSubmit={(event) => onSubmit(event as unknown as Parameters<typeof onSubmit>[0])}
      className="flex flex-col gap-4 max-w-md"
      data-testid="stall-apply-form"
    >
      <label className="flex flex-col gap-1">
        <span className="label-md">Your stall&apos;s name</span>
        <input
          name="store_name"
          type="text"
          autoComplete="organization"
          required
          aria-invalid={nameInvalid || undefined}
          className={fieldClass(nameInvalid)}
          data-testid="store-name"
        />
        {nameInvalid ? (
          <span className="label-sm text-negative" data-testid="store-name-error">
            Use at least one letter (A to Z) or digit in the name.
          </span>
        ) : null}
      </label>
      <label className="flex flex-col gap-1">
        <span className="label-md">Your name</span>
        <input
          name="member_name"
          type="text"
          autoComplete="name"
          required
          defaultValue={memberName}
          className={fieldClass(false)}
          data-testid="member-name"
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="label-md">Your password</span>
        <span className="label-sm text-secondary">The one you sign in with. It confirms this is you; it is not stored.</span>
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          required
          aria-invalid={passwordInvalid || undefined}
          className={fieldClass(passwordInvalid)}
          data-testid="stall-password"
        />
      </label>

      {outcome ? <StallFormOutcomeView outcome={outcome} /> : null}

      <Button type="submit" loading={pending} disabled={pending} className="py-3 flex justify-center items-center" data-testid="apply-submit">
        Apply to open your stall
      </Button>
    </form>
  )
}
