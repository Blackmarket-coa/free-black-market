import { featureLabels, playbookLabel } from "@/lib/portal/presentation"
import type { ResolvedPortal } from "@/lib/portal/capabilities"

type LiveStore = NonNullable<ResolvedPortal["stall"]["store"]>

const STATUS_WORDS: Record<LiveStore["status"], string> = {
  ACTIVE: "Open",
  INACTIVE: "Not active",
  SUSPENDED: "Suspended",
}

const ROLE_WORDS: Record<LiveStore["role"], string> = {
  owner: "You own this stall.",
  admin: "You're one of this stall's admins.",
  member: "You're a member of this stall.",
}

/**
 * The store the login acts for, as the backend read it just now (contract
 * §3 `store`): its name, whether it is open, the member's role, its kind and
 * the tools it already has. Only what is already the member's: nothing here
 * is offered or priced.
 */
export const StallFacts = ({ store }: { store: LiveStore }) => (
  <div className="flex flex-col gap-1" data-testid="stall-facts">
    <p className="label-lg break-words">{store.name}</p>
    <p className="label-md text-secondary">
      {STATUS_WORDS[store.status]}
      {store.playbook ? ` · ${playbookLabel(store.playbook)}` : ""}
    </p>
    <p className="label-md text-secondary">{ROLE_WORDS[store.role]}</p>
    {store.tools.length > 0 ? (
      <p className="label-md text-secondary">Its tools: {featureLabels(store.tools).join(", ")}.</p>
    ) : null}
  </div>
)
