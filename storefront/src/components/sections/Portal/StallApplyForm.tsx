"use client"

import { useActionState, useEffect, useRef } from "react"
import { useRouter } from "next/navigation"
import { Button } from "@/components/atoms"
import { applyToSell } from "@/lib/data/portal"
import {
  NO_ANSWER_OUTCOME,
  applyOutcome,
  focusTargetFor,
  type StallFormOutcome,
} from "@/lib/portal/stall-outcome"
import { cn } from "@/lib/utils"
import { StallFormOutcomeView } from "./StallFormOutcomeView"
import { fieldOf, focusOn } from "./stall-form"

/** What the form keeps between attempts: the outcome and the two names. Never the password. */
export type ApplyFormState = {
  outcome: StallFormOutcome | null
  storeName: string
  memberName: string
}

const NOTICE_ID = "stall-apply-outcome"
const STORE_NAME_ERROR_ID = "store-name-error"

/**
 * "Open your stall": the application form (plan §6). The member gives a
 * stall name, their name and their password; `applyToSell` signs in with the
 * login's own address, files one application and keeps no token.
 *
 * A React form action (lib: components/sections/Portal/stall-form.ts says
 * why): a submit before the page's JavaScript has run is held and replayed,
 * never sent as a GET with the password in the URL. The password is read
 * from the submitted form and goes nowhere but `applyToSell`; it is never
 * held in state, and React empties the field when the attempt is over. The
 * two names are kept, so a wrong password costs only the password.
 *
 * After a failure, focus goes to the field to look at again, or to the
 * notice.
 */
export const StallApplyForm = ({ memberName }: { memberName: string }) => {
  const router = useRouter()
  const storeNameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const noticeRef = useRef<HTMLDivElement>(null)

  const [state, action, pending] = useActionState(
    async (_previous: ApplyFormState, formData: FormData): Promise<ApplyFormState> => {
      const input = {
        storeName: fieldOf(formData, "store_name"),
        memberName: fieldOf(formData, "member_name"),
        password: fieldOf(formData, "password"),
      }
      let outcome: StallFormOutcome
      try {
        outcome = applyOutcome(await applyToSell(input))
      } catch {
        outcome = NO_ANSWER_OUTCOME
      }
      if (outcome.refresh) router.refresh()
      return { outcome, storeName: input.storeName, memberName: input.memberName }
    },
    { outcome: null, storeName: "", memberName }
  )

  useEffect(() => {
    const target = focusTargetFor(state.outcome)
    focusOn(target === "storeName" ? storeNameRef.current : target === "password" ? passwordRef.current : target === "notice" ? noticeRef.current : null)
  }, [state.outcome])

  return (
    <StallApplyFormView
      state={state}
      pending={pending}
      action={action}
      refs={{ storeName: storeNameRef, password: passwordRef, notice: noticeRef }}
    />
  )
}

export type StallApplyFormViewProps = {
  state: ApplyFormState
  pending: boolean
  /** The form's action: a function, so React serves the form with no URL to send it to. */
  action: (formData: FormData) => void
  refs?: {
    storeName?: React.Ref<HTMLInputElement>
    password?: React.Ref<HTMLInputElement>
    notice?: React.Ref<HTMLDivElement>
  }
}

const fieldClass = (invalid: boolean) => cn("border rounded-sm p-3 bg-primary", invalid && "border-negative")

export function StallApplyFormView({ state, pending, action, refs }: StallApplyFormViewProps) {
  const { outcome } = state
  const nameInvalid = outcome?.invalid === "storeName"
  const passwordInvalid = outcome?.invalid === "password"
  return (
    <form action={action} className="flex flex-col gap-4 max-w-md" data-testid="stall-apply-form">
      <label className="flex flex-col gap-1">
        <span className="label-md">Your stall&apos;s name</span>
        <input
          ref={refs?.storeName}
          name="store_name"
          type="text"
          autoComplete="organization"
          required
          defaultValue={state.storeName}
          aria-invalid={nameInvalid || undefined}
          aria-describedby={nameInvalid ? STORE_NAME_ERROR_ID : undefined}
          className={fieldClass(nameInvalid)}
          data-testid="store-name"
        />
        {nameInvalid ? (
          <span id={STORE_NAME_ERROR_ID} className="label-sm text-negative" data-testid="store-name-error">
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
          defaultValue={state.memberName}
          className={fieldClass(false)}
          data-testid="member-name"
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="label-md">Your password</span>
        <span className="label-sm text-secondary">The one you sign in with. It confirms this is you; it is not stored.</span>
        <input
          ref={refs?.password}
          name="password"
          type="password"
          autoComplete="current-password"
          required
          aria-invalid={passwordInvalid || undefined}
          aria-describedby={passwordInvalid ? NOTICE_ID : undefined}
          className={fieldClass(passwordInvalid)}
          data-testid="stall-password"
        />
      </label>

      {outcome ? <StallFormOutcomeView outcome={outcome} id={NOTICE_ID} focusRef={refs?.notice} /> : null}

      <Button type="submit" loading={pending} disabled={pending} className="py-3 flex justify-center items-center" data-testid="apply-submit">
        Apply to open your stall
      </Button>
    </form>
  )
}
