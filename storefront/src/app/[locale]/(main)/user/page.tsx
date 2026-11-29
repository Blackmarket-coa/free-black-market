import type { Metadata } from "next"
import type { HttpTypes } from "@medusajs/types"
import { AccountLoadingState, LoginForm, UserNavigation } from "@/components/molecules"
import { PortalHome } from "@/components/sections/Portal/PortalHome"
import type { HomeLiveData, LiveCount } from "@/components/sections/Portal/PortalDestinations"
import { retrieveCustomerContext } from "@/lib/data/customer"
import { listOrders } from "@/lib/data/orders"
import { retrievePortalBuild, retrievePortalContext } from "@/lib/data/portal"
import { getUserWishlists } from "@/lib/data/wishlist"
import { phase1ModuleFlags } from "@/lib/feature-flags"
import { resolvePortal } from "@/lib/portal/capabilities"
import { waitSentence } from "@/lib/portal/presentation"


export const metadata: Metadata = {
  title: "Your Account",
  description: "Manage your account dashboard and profile details.",
}

export default async function UserPage() {
  const { customer, isAuthenticated } = await retrieveCustomerContext()

  if (!customer) {
    if (!isAuthenticated) return <LoginForm />
    return <AccountLoadingState title="Account" />
  }

  // The unified member portal (NEXT_PUBLIC_FF_UNIFIED_PORTAL_V1). With the
  // flag off this page is what it was before the portal, and asks the
  // portal nothing.
  if (!phase1ModuleFlags.unifiedPortal) return <AccountHome customer={customer} />
  return configuredHome(customer)
}

/** Today's `/user`: the page as it was before the portal. Also what the portal shows when the API's flag is off. */
function AccountHome({ customer }: { customer: HttpTypes.StoreCustomer }) {
  return (
    <main className="container">
      <div className="grid grid-cols-1 md:grid-cols-4 mt-6 gap-5 md:gap-8">
        <UserNavigation />
        <div className="md:col-span-3">
          <h1 className="heading-xl uppercase">
            {customer.first_name ? `Welcome ${customer.first_name}` : "Welcome"}
          </h1>
          <p className="label-md">Your account is ready to go!</p>
        </div>
      </div>
    </main>
  )
}

/** The latest order, for the buying card. Its own read: a failure here touches nothing else. */
async function latestOrder(): Promise<LiveCount> {
  try {
    const orders = await listOrders(1)
    const latest = orders[0]?.created_at
    return { ok: true, count: orders.length, latestAt: latest ? String(latest) : null }
  } catch {
    return { ok: false }
  }
}

/** How many things are saved, for the wishlist card. Its own read too. */
async function savedCount(): Promise<LiveCount> {
  try {
    const { wishlists } = await getUserWishlists()
    return { ok: true, count: wishlists?.[0]?.products?.length ?? 0 }
  } catch {
    return { ok: false }
  }
}

/**
 * The configured home (plan §5): the portal's context and build, read beside
 * the account's own data, and none of them waiting on another.
 *
 * - The API's flag off (`feature_disabled`), or the account outside a cohort
 *   (`not_available`): today's page. The flag fails closed.
 * - The context could not be read: the home still renders, with a notice,
 *   listing what never depends on it (the market, buying, messages, the
 *   wishlist, the build) and nothing about the stall.
 * - The build could not be read: the starting places, with a notice.
 */
async function configuredHome(customer: HttpTypes.StoreCustomer) {
  const [context, build, orders, wishlist] = await Promise.all([
    retrievePortalContext(),
    retrievePortalBuild(),
    latestOrder(),
    savedCount(),
  ])

  if (!context.ok && (context.reason === "feature_disabled" || context.reason === "not_available")) {
    return <AccountHome customer={customer} />
  }

  const live: HomeLiveData = { orders, wishlist }
  const readBuild = build.ok ? build.build : null
  const contextNotice = context.ok
    ? null
    : context.reason === "rate_limited"
      ? `${context.message} ${waitSentence(context.retryAfterSeconds)}`
      : context.message
  const buildNotice = build.ok
    ? null
    : "We couldn't load your build just now, so your portal shows its starting places. Try again in a moment."

  const portal = context.ok
    ? resolvePortal({
        context: context.context,
        applied: readBuild?.applied?.decision ?? null,
        sellerSession: context.sellerSession,
        flags: { unifiedPortal: true },
      })
    : null

  return (
    <PortalHome
      greetingName={customer.first_name || null}
      portal={portal}
      contextNotice={contextNotice}
      contextSignedOut={!context.ok && context.reason === "signed_out"}
      build={readBuild}
      buildNotice={buildNotice}
      live={live}
    />
  )
}
