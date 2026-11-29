import type { Metadata } from "next"
import { notFound, redirect } from "next/navigation"
import { AccountLoadingState, LoginForm, UserNavigation } from "@/components/molecules"
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { PortalNotice } from "@/components/sections/Portal/PortalNotice"
import { PortalSurvey } from "@/components/sections/Portal/PortalSurvey"
import { retrieveCustomerContext } from "@/lib/data/customer"
import { retrievePortalBuild } from "@/lib/data/portal"
import { phase1ModuleFlags } from "@/lib/feature-flags"
import { waitSentence } from "@/lib/portal/presentation"

/**
 * With the portal flag off this page does not exist, its title included:
 * a static `metadata` export was served (and became the tab's title) even
 * though the page itself answered 404 (measured in review). The middleware
 * keeps the request from reaching this route at all with the flag off; this
 * is the same rule where the route is reached anyway.
 */
export async function generateMetadata(): Promise<Metadata> {
  if (!phase1ModuleFlags.unifiedPortal) notFound()
  return {
    title: "Your Build",
    description: "Answer a few questions and your account puts what you came for first.",
  }
}

/**
 * `/user/build`: the survey that builds the member's portal (plan §4).
 * Signed-in members only (owner's answer 6). With the storefront's portal
 * flag off this page does not exist, as before the portal; with the API's
 * flag off it sends the member to today's `/user`.
 */
export default async function BuildPage({ params }: { params: Promise<{ locale: string }> }) {
  if (!phase1ModuleFlags.unifiedPortal) notFound()

  const { customer, isAuthenticated } = await retrieveCustomerContext()
  if (!customer) {
    if (!isAuthenticated) return <LoginForm />
    return <AccountLoadingState title="Your build" />
  }

  const build = await retrievePortalBuild()
  if (!build.ok && (build.reason === "feature_disabled" || build.reason === "not_available")) {
    const { locale } = await params
    redirect(`/${locale}/user`)
  }

  return (
    <main className="container">
      <div className="grid grid-cols-1 md:grid-cols-4 mt-6 gap-5 md:gap-8">
        <UserNavigation />
        <div className="md:col-span-3 min-w-0">
          {build.ok ? (
            <PortalSurvey build={build.build} />
          ) : (
            <section className="flex flex-col gap-4" data-testid="build-unavailable">
              <h1 className="heading-lg uppercase">Build your portal</h1>
              <PortalNotice tone="error">
                {build.reason === "rate_limited" ? `${build.message} ${waitSentence(build.retryAfterSeconds)}` : build.message}
              </PortalNotice>
              <div className="flex flex-wrap gap-4">
                <LocalizedClientLink href="/user/build" className="label-md underline">
                  Try again
                </LocalizedClientLink>
                <LocalizedClientLink href="/user" className="label-md underline">
                  Back to your account
                </LocalizedClientLink>
              </div>
            </section>
          )}
        </div>
      </div>
    </main>
  )
}
