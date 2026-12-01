import type { Metadata } from "next"
import { notFound, redirect } from "next/navigation"
import { AccountLoadingState, LoginForm, UserNavigation } from "@/components/molecules"
import { StallPanel } from "@/components/sections/Portal/StallPanel"
import { retrieveCustomerContext } from "@/lib/data/customer"
import { retrievePortalBuild, retrievePortalContext } from "@/lib/data/portal"
import { phase1ModuleFlags } from "@/lib/feature-flags"
import { resolvePortal } from "@/lib/portal/capabilities"
import { waitSentence } from "@/lib/portal/presentation"

/** As on /user/build: with the portal flag off there is no page and no title. */
export async function generateMetadata(): Promise<Metadata> {
  if (!phase1ModuleFlags.unifiedPortal) notFound()
  return {
    title: "Your Stall",
    description: "Open your stall, follow your application, and open your stall's tools.",
  }
}

/**
 * `/user/stall`: "Open your stall" (plan §6), the member portal's one real
 * task, and the step-up that opens a live stall's tools. Signed-in members
 * only. With the storefront's portal flag off this page does not exist, as
 * before the portal; with the API's flag off it sends the member to today's
 * `/user`.
 */
export default async function StallPage({ params }: { params: Promise<{ locale: string }> }) {
  if (!phase1ModuleFlags.unifiedPortal) notFound()

  const { customer, isAuthenticated } = await retrieveCustomerContext()
  if (!customer) {
    if (!isAuthenticated) return <LoginForm />
    return <AccountLoadingState title="Your stall" />
  }

  const [context, build] = await Promise.all([retrievePortalContext(), retrievePortalBuild()])
  if (!context.ok && (context.reason === "feature_disabled" || context.reason === "not_available")) {
    const { locale } = await params
    redirect(`/${locale}/user`)
  }

  const readBuild = build.ok ? build.build : null
  const portal = context.ok
    ? resolvePortal({
        context: context.context,
        applied: readBuild?.applied?.decision ?? null,
        sellerSession: context.sellerSession,
        flags: { unifiedPortal: true },
      })
    : null
  const contextNotice = context.ok
    ? null
    : context.reason === "rate_limited"
      ? `${context.message} ${waitSentence(context.retryAfterSeconds)}`
      : context.message

  return (
    <main className="container">
      <div className="grid grid-cols-1 md:grid-cols-4 mt-6 gap-5 md:gap-8">
        <UserNavigation />
        <div className="md:col-span-3 min-w-0">
          <StallPanel
            portal={portal}
            contextNotice={contextNotice}
            build={readBuild}
            buildFailed={!build.ok}
            memberName={[customer.first_name, customer.last_name].filter(Boolean).join(" ")}
          />
        </div>
      </div>
    </main>
  )
}
