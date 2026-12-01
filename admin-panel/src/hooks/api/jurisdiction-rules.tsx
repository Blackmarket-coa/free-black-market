import type { QueryClient } from "@tanstack/react-query"
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

import { backendUrl, sdk } from "@lib/client"
import { queryKeysFactory } from "@lib/query-key-factory"
import type {
  AdminJurisdictionCoverageResponse,
  AdminJurisdictionRuleDraftBody,
  AdminJurisdictionRuleDraftResponse,
  AdminJurisdictionRuleErrorBody,
  AdminJurisdictionRuleListParams,
  AdminJurisdictionRuleListResponse,
  AdminJurisdictionRuleResponse,
  AdminJurisdictionRuleReviewBody,
  AdminJurisdictionRuleReviewResponse,
  AdminJurisdictionRuleWithdrawBody,
  AdminJurisdictionRuleWithdrawResponse,
  AdminJurisdictionSourceListResponse,
  FlattenedFieldErrors,
  JurisdictionProgram,
} from "@custom-types/jurisdiction-rule"

/**
 * Jurisdiction rules (Plates pilot, phase 3): the admin sign-off screens over
 * `backend/src/api/admin/jurisdiction-rules/**`, `/admin/jurisdiction-coverage`
 * and `/admin/jurisdiction-sources`. Not behind `FF_PLATES_V1`: the owner signs
 * every rule off before the flag is turned on for sellers.
 *
 * Reads go through the panel's SDK client, as `disputes.tsx` does, and refetch
 * when their screen mounts (`refetchOnMount: "always"`, overriding the
 * panel-wide `false` in lib/query-client.ts): two admins can be working on the
 * same rules. That covers opening a screen, not moving between versions
 * inside the detail screen: following a history link changes only `:id`, the
 * screen stays mounted, and with the panel's 90-second `staleTime` a version
 * seen in the last 90 seconds was shown from cache with no request. The
 * detail query therefore has `staleTime: 0`, so every version shown is asked
 * for again, and the screen does not offer a sign-off while that request is
 * in flight (`rule-detail.tsx`). The content hash still refuses a sign-off
 * of text that moved on; this keeps the page from offering one.
 *
 * The three writes do not go through `sdk.client.fetch`. Its `FetchError`
 * keeps only `message` and `status` and drops the rest of the refusal body
 * (`@medusajs/js-sdk` `normalizeResponse`), and these routes put what the
 * reviewer needs there: `type` tells `stale_review` from
 * `content_hash_mismatch` (both 409), and `errors` carries every reason a
 * draft was refused (a 400 otherwise reads only "This is not a usable rule
 * draft."). `postRuleAction` sends the same request the SDK would (the SDK's
 * token, base URL and JSON headers) and keeps the whole body.
 */

export const jurisdictionRuleQueryKeys = queryKeysFactory("jurisdiction_rule")
export const jurisdictionCoverageQueryKeys = queryKeysFactory("jurisdiction_coverage")
export const jurisdictionSourceQueryKeys = queryKeysFactory("jurisdiction_source")

/** A refusal from a jurisdiction-rule write route, with its body kept whole. */
export class RuleRequestError extends Error {
  readonly status: number
  readonly type: string | null
  readonly errors: string[] | FlattenedFieldErrors | null
  /**
   * Whether the refusal came with a JSON body, as every refusal from these
   * routes does. A proxy's or a firewall's page (HTML, or nothing) does not,
   * and is not read as the backend's answer.
   */
  readonly jsonBody: boolean

  constructor(status: number, body: AdminJurisdictionRuleErrorBody | null, statusText = "") {
    const message = typeof body?.message === "string" && body.message.trim() ? body.message : statusText
    super(message)
    this.name = "RuleRequestError"
    this.status = status
    this.type = typeof body?.type === "string" ? body.type : null
    this.errors = body?.errors ?? null
    this.jsonBody = body !== null
  }
}

/** The address the SDK would send `path` to (its `getBaseUrl` and path join). */
export function ruleApiUrl(path: string): string {
  const base =
    typeof window !== "undefined" && (backendUrl === "" || backendUrl === "/") ? window.location.origin : backendUrl
  const root = new URL(base)

  return new URL(`${root.pathname.replace(/\/$/, "")}/${path.replace(/^\//, "")}`, root.origin).toString()
}

/**
 * POST a JSON body with the admin's token, as `sdk.client.fetch` does, and
 * throw a `RuleRequestError` carrying the refusal's `type`, `message` and
 * `errors` on anything but a 2xx.
 */
export async function postRuleAction<T>(path: string, body: unknown): Promise<T> {
  const token = await sdk.client.getToken()
  const response = await fetch(ruleApiUrl(path), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    // The SDK's own setting for token auth, which is what `@lib/client` uses.
    credentials: "omit",
    body: JSON.stringify(body),
  })
  const payload: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    throw new RuleRequestError(
      response.status,
      payload && typeof payload === "object" ? (payload as AdminJurisdictionRuleErrorBody) : null,
      response.statusText
    )
  }
  // A 2xx that is not a JSON object (a proxy's or a static host's page) says
  // nothing about whether the write landed. Not a success to report.
  if (!payload || typeof payload !== "object") {
    throw new RuleRequestError(response.status, {
      type: "unreadable_response",
      message: `The server answered HTTP ${response.status}, but its reply was not the JSON this screen expects.`,
    })
  }

  return payload as T
}

const rulePath = (id: string, action?: "review" | "withdraw") =>
  `/admin/jurisdiction-rules/${encodeURIComponent(id)}${action ? `/${action}` : ""}`

/**
 * The read options, as builders the hooks use and the specs drive through a
 * `QueryObserver`, so what "refetch on mount" and "stale at once" mean is
 * pinned without a DOM.
 */
export const ruleListQuery = (params?: AdminJurisdictionRuleListParams) =>
  queryOptions({
    queryKey: jurisdictionRuleQueryKeys.list(params),
    queryFn: () =>
      sdk.client.fetch<AdminJurisdictionRuleListResponse>("/admin/jurisdiction-rules", { query: params }),
    refetchOnMount: "always",
  })

export const ruleDetailQuery = (id: string) =>
  queryOptions({
    queryKey: jurisdictionRuleQueryKeys.detail(id),
    queryFn: () => sdk.client.fetch<AdminJurisdictionRuleResponse>(rulePath(id)),
    enabled: !!id,
    refetchOnMount: "always",
    // Stale at once: moving to another version inside the screen (only `:id`
    // changes, nothing remounts) asks for it again instead of showing a copy
    // up to 90 seconds old.
    staleTime: 0,
  })

export const coverageQuery = (program: JurisdictionProgram = "home_based_food") =>
  queryOptions({
    queryKey: jurisdictionCoverageQueryKeys.list({ program }),
    queryFn: () =>
      sdk.client.fetch<AdminJurisdictionCoverageResponse>("/admin/jurisdiction-coverage", { query: { program } }),
    refetchOnMount: "always",
  })

export const useJurisdictionRules = (params?: AdminJurisdictionRuleListParams) => {
  const { data, ...rest } = useQuery(ruleListQuery(params))

  return { ...rest, rules: data?.rules, count: data?.count }
}

export const useJurisdictionRule = (id: string) => {
  const { data, ...rest } = useQuery(ruleDetailQuery(id))

  return { ...rest, rule: data?.rule, history: data?.history, sources: data?.sources }
}

/** Every state and DC with its coverage for one program (the backend's default is `home_based_food`). */
export const useJurisdictionCoverage = (program: JurisdictionProgram = "home_based_food") => {
  const { data, ...rest } = useQuery(coverageQuery(program))

  return { ...rest, jurisdictions: data?.jurisdictions }
}

/** The archived documents a correction can cite, for one jurisdiction. */
export const useJurisdictionSources = (jurisdictionCode: string, options?: { enabled?: boolean }) => {
  const { data, ...rest } = useQuery({
    queryKey: jurisdictionSourceQueryKeys.list({ jurisdiction_code: jurisdictionCode }),
    queryFn: () =>
      sdk.client.fetch<AdminJurisdictionSourceListResponse>("/admin/jurisdiction-sources", {
        query: { jurisdiction_code: jurisdictionCode },
      }),
    enabled: !!jurisdictionCode && (options?.enabled ?? true),
  })

  return { ...rest, sources: data?.sources }
}

/**
 * What every write changes: the version it names, the other versions of the
 * same rule (a sign-off supersedes the previous reviewed version, a new draft
 * the pending one), the lists, and coverage, which the backend recomputes in
 * the same transaction. Run on a refusal too: a 409 means the rule moved on
 * the server, and the page should show where it stands now rather than keep
 * offering an action that can no longer succeed. Lists and coverage refetch
 * even when not on screen (`refetchType: "all"`), so the list is current by
 * the time the admin goes back to it; details refetch where shown, and every
 * read refetches on mount anyway.
 */
export async function invalidateAfterRuleWrite(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: jurisdictionRuleQueryKeys.lists(), refetchType: "all" }),
    queryClient.invalidateQueries({ queryKey: jurisdictionRuleQueryKeys.details() }),
    queryClient.invalidateQueries({ queryKey: jurisdictionCoverageQueryKeys.all, refetchType: "all" }),
  ])
}

/**
 * Never resent automatically. The panel-wide default retries a failed
 * mutation once (lib/query-client.ts), which would send a sign-off twice on a
 * 409 or a dropped connection, and would make the admin wait for a second
 * refusal of a 400. `onSettled` returns its promise, so the mutation stays
 * pending, and its button disabled, until the page has the rule's new state.
 */
const writeOptions = (queryClient: QueryClient) => ({
  retry: false as const,
  onSettled: () => invalidateAfterRuleWrite(queryClient),
})

/**
 * Sign off one version. The body's `expected_content_sha256` is the hash of
 * the version the page loaded; the caller passes it in (`reviewSubmission` in
 * `routes/jurisdiction-rules/rule-review.ts`) and nothing here recomputes or
 * refetches it, so a page that went stale gets the backend's 409.
 */
export const reviewRuleMutation = (queryClient: QueryClient, id: string) => ({
  ...writeOptions(queryClient),
  mutationKey: [...jurisdictionRuleQueryKeys.all, "review", id],
  mutationFn: (body: AdminJurisdictionRuleReviewBody) =>
    postRuleAction<AdminJurisdictionRuleReviewResponse>(rulePath(id, "review"), body),
})

export const withdrawRuleMutation = (queryClient: QueryClient, id: string) => ({
  ...writeOptions(queryClient),
  mutationKey: [...jurisdictionRuleQueryKeys.all, "withdraw", id],
  mutationFn: (body: AdminJurisdictionRuleWithdrawBody) =>
    postRuleAction<AdminJurisdictionRuleWithdrawResponse>(rulePath(id, "withdraw"), body),
})

/** Propose a draft: for an existing key, the next version, which is how a correction is proposed. */
export const proposeRuleMutation = (queryClient: QueryClient) => ({
  ...writeOptions(queryClient),
  mutationKey: [...jurisdictionRuleQueryKeys.all, "propose"],
  mutationFn: (body: AdminJurisdictionRuleDraftBody) =>
    postRuleAction<AdminJurisdictionRuleDraftResponse>("/admin/jurisdiction-rules", body),
})

export const useReviewJurisdictionRule = (id: string) => {
  const queryClient = useQueryClient()

  return useMutation(reviewRuleMutation(queryClient, id))
}

export const useWithdrawJurisdictionRule = (id: string) => {
  const queryClient = useQueryClient()

  return useMutation(withdrawRuleMutation(queryClient, id))
}

export const useProposeJurisdictionRule = () => {
  const queryClient = useQueryClient()

  return useMutation(proposeRuleMutation(queryClient))
}
