import { PortalSessionKeeper } from "@/components/providers/PortalSessionKeeper"
import { VendorSessionKeeper } from "@/components/providers/VendorSessionKeeper"
import { retrieveSellerSessionState } from "@/lib/data/session"
import { phase1ModuleFlags } from "@/lib/feature-flags"
import type { SellerSessionState } from "@/lib/helpers/seller-token"

export default async function UserLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // With the unified member portal's flag off, `/user` is what it was
  // before the portal: no keeper, nothing read.
  if (!phase1ModuleFlags.unifiedPortal) return <div className="-mt-6">{children}</div>

  return (
    <div className="-mt-6">
      {/* Renews the member's customer session (lib/data/session.ts). Here
          and nowhere else: each refresh draws on the sign-in limit every
          visitor shares (SD-58). */}
      <PortalSessionKeeper />
      {/* Renews a seller session ONLY when it is this member's own login.
          VendorSessionKeeper renews whatever seller cookie the device holds,
          whoever's it is (measured in the foundation's review), so another
          login's session left on a shared device is never kept alive from
          here. */}
      {(await sellerSessionHere()) === "same_login" ? <VendorSessionKeeper /> : null}
      {children}
    </div>
  )
}

/** Whose seller session is on this device; "none" when that cannot be read. */
async function sellerSessionHere(): Promise<SellerSessionState> {
  try {
    return await retrieveSellerSessionState()
  } catch {
    return "none"
  }
}
