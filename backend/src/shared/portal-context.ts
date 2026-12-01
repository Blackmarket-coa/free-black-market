import type { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { LINK_NEEDS_SUPPORT, resolveLinkedStore } from "./linked-store"
import { loginAddressOf } from "./seller-actor"
import { effectiveFeatureKeysForSeller, type UiFeatureKey } from "./extension-keys"
import { PLAYBOOK_MODULE } from "../modules/playbook"
import type PlaybookService from "../modules/playbook/service"
import { PLAYBOOK_IDS } from "../modules/playbook/recipes"
import type { PlaybookId } from "../modules/playbook/recipes/types"
import { REQUEST_MODULE } from "../modules/request"
import type RequestModuleService from "../modules/request/service"
import { isSellerRequestType } from "../modules/request/validators"
import { SELLER_EXTENSION_MODULE } from "../modules/seller-extension"
import type SellerExtensionService from "../modules/seller-extension/service"
import { listSellerMetadataRecords } from "../modules/seller-extension/metadata-service"
import { PORTAL_BUILD_MODULE } from "../modules/portal-build"
import type PortalBuildModuleService from "../modules/portal-build/service"

/**
 * `GET /store/portal/context` (docs/contracts/unified-portal-v1.md §3): facts
 * about the signed-in login, read live, for the storefront's capability
 * resolver. Nothing here decides a capability's state.
 *
 * Who acts for which store is SD-144's rule, not re-derived here: the link
 * kind is `resolveLinkedStore` (shared/linked-store.ts) on the live auth
 * identity's `app_metadata`, which classifies a member-id or seller-id link
 * exactly as both vendor gates resolve it (shared/seller-actor.ts), and the
 * login's address is `loginAddressOf`. So a store the context calls `live` is
 * the store, and the member, that this login's seller token acts as behind
 * `/vendor/*` (pinned against `/vendor/sellers/me` by
 * integration-tests/http/store-portal-context.spec.ts).
 *
 * The projection is an allowlist: no seller, member or request ids, no other
 * members, no payouts or Stripe, no answers (those are on the build route).
 * `portal-context.unit.spec.ts` fails on any extra key.
 */

export const PORTAL_CONTRACT = "unified-portal-v1"

export type PortalStore =
  | { link: "none" }
  | { link: "removed" }
  | { link: "closed" }
  | { link: "unmatched"; message: string }
  | {
      link: "live"
      name: string
      handle: string
      store_status: "ACTIVE" | "INACTIVE" | "SUSPENDED"
      role: "owner" | "admin" | "member"
      playbook: PlaybookId | null
      feature_keys: UiFeatureKey[]
    }

export type PortalApplication = {
  status: "pending" | "accepted" | "rejected" | "completed" | "cancelled"
  submitted_at: string
}

export type PortalContext = {
  contract: typeof PORTAL_CONTRACT
  login: { email: string | null }
  store: PortalStore
  application: PortalApplication | null
  build: { draft_revision: number; applied_version: number | null; applied_at: string | null }
}

/** The live auth identity, as the portal's live-login check read it. */
export type PortalLogin = {
  id: string
  app_metadata?: Record<string, unknown> | null
  /**
   * Its provider identities' ids: Mercur's `POST /vendor/sellers` records one
   * of these as a request's `submitter_id`, where FBM's registration records
   * the auth identity's (`lib/login-shared.ts` `inspectLogin`).
   */
  provider_identity_ids?: string[]
}

type Rows<T> = { rows?: T[] }

const STORE_STATUSES = new Set(["ACTIVE", "INACTIVE", "SUSPENDED"])
const MEMBER_ROLES = new Set(["owner", "admin", "member"])
const REQUEST_STATUSES = new Set(["pending", "accepted", "rejected", "completed", "cancelled"])

const iso = (value: unknown): string | null => {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === "string" && value) return new Date(value).toISOString()
  return null
}

async function liveStore(
  scope: MedusaContainer,
  seller: { id: string; name: string; handle: string },
  memberId: string
): Promise<PortalStore> {
  const pg = scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const [status, member, assignments, metadata] = await Promise.all([
    pg.raw(`SELECT store_status FROM seller WHERE id = ? AND deleted_at IS NULL`, [seller.id]) as Promise<
      Rows<{ store_status: string }>
    >,
    // The member the login acts as, as the gate resolved it: its own role,
    // nobody else's.
    pg.raw(`SELECT role FROM member WHERE id = ? AND deleted_at IS NULL`, [memberId]) as Promise<Rows<{ role: string }>>,
    scope.resolve<PlaybookService>(PLAYBOOK_MODULE).listPlaybookAssignments({ seller_id: seller.id }),
    listSellerMetadataRecords(scope.resolve<SellerExtensionService>(SELLER_EXTENSION_MODULE), { seller_id: seller.id }),
  ])
  const storeStatus = status.rows?.[0]?.store_status
  const role = member.rows?.[0]?.role
  const recipe = (assignments as Array<{ recipe_id?: string }>)[0]?.recipe_id
  const meta = (metadata as Array<{ enabled_extensions?: unknown; vendor_type?: string | null }>)[0] ?? null
  return {
    link: "live",
    name: seller.name,
    handle: seller.handle,
    // Mercur's enums; anything else would be a schema this contract does not know.
    store_status: (STORE_STATUSES.has(String(storeStatus)) ? storeStatus : "INACTIVE") as "ACTIVE" | "INACTIVE" | "SUSPENDED",
    role: (MEMBER_ROLES.has(String(role)) ? role : "member") as "owner" | "admin" | "member",
    playbook: recipe && (PLAYBOOK_IDS as string[]).includes(recipe) ? (recipe as PlaybookId) : null,
    // What the store's vendor panel turns on: its stored array, else its
    // assigned playbook's defaults, else its vendor_type's.
    feature_keys: effectiveFeatureKeysForSeller(meta, recipe ?? null),
  }
}

async function newestSellerApplication(
  scope: MedusaContainer,
  login: PortalLogin
): Promise<PortalApplication | null> {
  const submitterIds = [login.id, ...(login.provider_identity_ids ?? [])]
  const requests = (await scope
    .resolve<RequestModuleService>(REQUEST_MODULE)
    .listRequests({ submitter_id: submitterIds }, { order: { created_at: "DESC" } })) as Array<{
    type: string
    status: string
    created_at: Date | string
  }>
  const newest = requests.find((request) => isSellerRequestType(request.type))
  if (!newest) return null
  const submitted = iso(newest.created_at)
  if (!submitted || !REQUEST_STATUSES.has(newest.status)) return null
  return { status: newest.status as PortalApplication["status"], submitted_at: submitted }
}

/** The portal context for a customer whose login the live-login check has read. */
export async function buildPortalContext(
  scope: MedusaContainer,
  input: { customerId: string; login: PortalLogin }
): Promise<PortalContext> {
  const { customerId, login } = input
  const [email, linked, application, build] = await Promise.all([
    loginAddressOf(scope, login.id),
    resolveLinkedStore(scope, login.app_metadata ?? null, login.id),
    newestSellerApplication(scope, login),
    scope.resolve<PortalBuildModuleService>(PORTAL_BUILD_MODULE).retrieveForCustomer(customerId),
  ])

  let store: PortalStore
  switch (linked.kind) {
    case "live":
      store = await liveStore(scope, linked.seller, linked.memberId)
      break
    case "unmatched":
      store = { link: "unmatched", message: LINK_NEEDS_SUPPORT }
      break
    default:
      store = { link: linked.kind }
  }

  return {
    contract: PORTAL_CONTRACT,
    login: { email },
    store,
    application,
    build: {
      draft_revision: build.build?.draft_revision ?? 0,
      applied_version: build.build?.applied_version ?? null,
      applied_at: iso(build.applied?.created_at),
    },
  }
}
