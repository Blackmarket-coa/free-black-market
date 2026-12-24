import type { Metadata } from "next"
import { AccountLoadingState, LoginForm, UserNavigation } from "@/components/molecules"
import { ReviewsToWrite } from "@/components/organisms"
import { retrieveCustomerContext } from "@/lib/data/customer"
import { listOrders } from "@/lib/data/orders"


export const metadata: Metadata = {
  title: "Your Reviews",
  description: "Manage reviews for your marketplace purchases.",
}

export default async function Page() {
  const { customer, isAuthenticated } = await retrieveCustomerContext()

  if (!customer) {
    if (!isAuthenticated) return <LoginForm />
    return <AccountLoadingState title="Reviews" />
  }

  const orders = await listOrders().catch((error: unknown) => {
    const failure = error as {
      status?: number
      statusCode?: number
      response?: { status?: number }
      cause?: { status?: number }
    } | null | undefined
    const status =
      failure?.status ??
      failure?.statusCode ??
      failure?.response?.status ??
      failure?.cause?.status
    if (
      status !== undefined &&
      status !== 429 &&
      !(typeof status === "number" && status >= 500 && status <= 599)
    ) {
      throw error
    }
    return null
  })
  if (orders === null) {
    return <AccountLoadingState title="Reviews" description="We couldn't load your reviews. Please try again in a moment." />
  }

  if (!orders) return null

  return (
    <main className="container">
      <div className="grid grid-cols-1 md:grid-cols-4 mt-6 gap-5 md:gap-8">
        <UserNavigation />
        <ReviewsToWrite
          orders={orders.filter((order) => order.reviews.length === 0)}
        />
      </div>
    </main>
  )
}
