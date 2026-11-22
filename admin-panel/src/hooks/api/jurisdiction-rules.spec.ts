import { MutationObserver, QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { queryClient as panelQueryClient } from "@lib/query-client"
import type { AdminJurisdictionRuleResponse, AdminJurisdictionRuleReviewBody } from "@custom-types/jurisdiction-rule"
import {
  RuleRequestError,
  jurisdictionCoverageQueryKeys,
  jurisdictionRuleQueryKeys,
  postRuleAction,
  proposeRuleMutation,
  reviewRuleMutation,
  withdrawRuleMutation,
} from "@hooks/api/jurisdiction-rules"
import {
  correctionFormFrom,
  correctionSubmission,
  reviewSubmission,
  singleFlight,
  submitRuleAction,
} from "@routes/jurisdiction-rules/rule-review"
import { FACT_SHEET_ID, FAQ_ID, historyOf, permitDraft } from "@routes/jurisdiction-rules/__fixtures__/rules"

const mocks = vi.hoisted(() => ({
  getToken: vi.fn<() => Promise<string | null>>(),
  sdkFetch: vi.fn<(path: string, init?: unknown) => Promise<unknown>>(),
}))

vi.mock("@lib/client", () => ({
  backendUrl: "https://api.example.test",
  sdk: { client: { getToken: () => mocks.getToken(), fetch: (path: string, init?: unknown) => mocks.sdkFetch(path, init) } },
}))

/** Every network call, in order: the SDK's reads and the writes' own fetch. */
let calls: Array<{ via: "sdk" | "fetch"; method: string; url: string; body?: unknown; headers?: Record<string, string> }>
let respond: (url: string, init: RequestInit) => Response

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

beforeEach(() => {
  calls = []
  mocks.getToken.mockResolvedValue("jwt-token")
  mocks.sdkFetch.mockImplementation(async (path) => {
    calls.push({ via: "sdk", method: "GET", url: path })

    return {}
  })
  respond = () => json(200, {})
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({
        via: "fetch",
        method: String(init.method),
        url: String(url),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        headers: init.headers as Record<string, string>,
      })

      return respond(String(url), init)
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

/** A client with the panel's own defaults, which retry a failed mutation once unless told not to. */
const newClient = () => new QueryClient({ defaultOptions: panelQueryClient.getDefaultOptions() })

const STALE = "Not marked reviewed: this version was replaced by a later one. Reload the rule."

describe("postRuleAction", () => {
  it("POSTs JSON with the admin's token to the backend, as the SDK would", async () => {
    respond = () => json(200, { ok: true })
    await expect(postRuleAction("/admin/jurisdiction-rules/jrule_1/review", { a: 1 })).resolves.toEqual({ ok: true })
    expect(calls).toEqual([
      {
        via: "fetch",
        method: "POST",
        url: "https://api.example.test/admin/jurisdiction-rules/jrule_1/review",
        body: { a: 1 },
        headers: { "content-type": "application/json", accept: "application/json", authorization: "Bearer jwt-token" },
      },
    ])
  })

  it("keeps the refusal's type, message and errors, which the SDK's FetchError drops", async () => {
    respond = () => json(400, { type: "invalid_request", message: "This is not a usable rule draft.", errors: ["citations[0].quote is required: the source's own words, verbatim"] })
    const error = await postRuleAction("/admin/jurisdiction-rules", {}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RuleRequestError)
    expect(error).toMatchObject({
      status: 400,
      type: "invalid_request",
      message: "This is not a usable rule draft.",
      errors: ["citations[0].quote is required: the source's own words, verbatim"],
    })
  })

  it("a refusal with no JSON body still says its status", async () => {
    respond = () => new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" })
    await expect(postRuleAction("/admin/jurisdiction-rules", {})).rejects.toMatchObject({
      status: 502,
      type: null,
      message: "Bad Gateway",
    })
  })
})

describe("Mark reviewed, through the mutation", () => {
  const loaded = (client: QueryClient) => {
    const data: AdminJurisdictionRuleResponse = { rule: permitDraft, history: historyOf(permitDraft), sources: [] }
    client.setQueryData(jurisdictionRuleQueryKeys.detail(permitDraft.id), data)

    return client.getQueryData<AdminJurisdictionRuleResponse>(jurisdictionRuleQueryKeys.detail(permitDraft.id))!.rule
  }
  const named = { [FACT_SHEET_ID]: "CPD Form #2210", [FAQ_ID]: "Are you interested in selling food out of your home?" }
  const describeReview = () => ({ title: "Signed off", detail: null })

  it("sends the loaded version's hash to its review route, without fetching the rule again first", async () => {
    const client = newClient()
    const rule = loaded(client)
    respond = () => json(200, { rule: { ...permitDraft, review_status: "reviewed" }, superseded_rule_id: null, coverage: {} })
    const observer = new MutationObserver(client, reviewRuleMutation(client, rule.id))

    const outcome = await submitRuleAction("review", reviewSubmission(rule, named, ""), (b) => observer.mutate(b), describeReview)

    expect(outcome).toMatchObject({ ok: true })
    expect(calls[0]).toMatchObject({
      via: "fetch",
      method: "POST",
      url: `https://api.example.test/admin/jurisdiction-rules/${permitDraft.id}/review`,
      body: { expected_content_sha256: permitDraft.content_sha256 },
    })
    expect(calls.filter((c) => c.via === "fetch")).toHaveLength(1)
  })

  /**
   * The page loaded version 1 as the pending draft; by the time the reviewer
   * clicks, a newer draft has replaced it. The request still carries version
   * 1's hash, so the backend refuses it, and the refusal comes back as a
   * refusal in the backend's words, sent once.
   */
  it("a stale page gets the backend's 409, once, as a refusal", async () => {
    const client = newClient()
    const rule = loaded(client)
    respond = () => json(409, { type: "stale_review", message: STALE })
    const observer = new MutationObserver(client, reviewRuleMutation(client, rule.id))

    const outcome = await submitRuleAction("review", reviewSubmission(rule, named, ""), (b) => observer.mutate(b), describeReview)

    expect(outcome).toMatchObject({ ok: false, status: 409, type: "stale_review", message: STALE, stale: true })
    const posts = calls.filter((c) => c.via === "fetch")
    expect(posts).toHaveLength(1)
    expect(posts[0].body).toEqual({ expected_content_sha256: permitDraft.content_sha256 })
  })

  it("a 403 comes back once, with the not-a-reviewer message", async () => {
    const client = newClient()
    const message = "No reviewer is configured, so nobody can review: JURISDICTION_RULE_REVIEWER_USER_IDS is not set on this deployment."
    respond = () => json(403, { type: "not_a_reviewer", message })
    const observer = new MutationObserver(client, reviewRuleMutation(client, permitDraft.id))

    const outcome = await submitRuleAction("review", reviewSubmission(loaded(client), named, ""), (b) => observer.mutate(b), describeReview)

    expect(outcome).toMatchObject({ ok: false, status: 403, type: "not_a_reviewer", message })
    expect(calls.filter((c) => c.via === "fetch")).toHaveLength(1)
  })

  it("is never retried: a refused write reaches the server once", async () => {
    for (const build of [
      (c: QueryClient) => new MutationObserver(c, reviewRuleMutation(c, permitDraft.id)),
      (c: QueryClient) => new MutationObserver(c, withdrawRuleMutation(c, permitDraft.id)),
    ]) {
      calls = []
      respond = () => json(409, { type: "conflict", message: "This version is already withdrawn." })
      const observer = build(newClient()) as MutationObserver<unknown, unknown, unknown>
      await observer.mutate({}).catch(() => undefined)
      expect(calls.filter((c) => c.via === "fetch")).toHaveLength(1)
    }
  })

  /**
   * TanStack Query does not deduplicate mutations: two calls send two
   * requests. That is why the button's handler is wrapped in `singleFlight`.
   */
  it("two calls send two requests unless the caller guards them, and one when it does", async () => {
    const client = newClient()
    const observer = new MutationObserver(client, reviewRuleMutation(client, permitDraft.id))
    const body: AdminJurisdictionRuleReviewBody = { expected_content_sha256: permitDraft.content_sha256 }
    respond = () => json(200, { rule: permitDraft, superseded_rule_id: null, coverage: {} })

    await Promise.all([observer.mutate(body), observer.mutate(body)])
    expect(calls.filter((c) => c.via === "fetch")).toHaveLength(2)

    calls = []
    const click = singleFlight(async () => {
      await observer.mutate(body)
    })
    await Promise.all([click(), click()])
    expect(calls.filter((c) => c.via === "fetch")).toHaveLength(1)
  })
})

describe("after a write, the list, the details and coverage are refetched", () => {
  const expectInvalidated = (spy: { mock: { calls: unknown[][] } }) => {
    const keys = spy.mock.calls.map((call) => (call[0] as { queryKey: unknown[] }).queryKey)
    expect(keys).toEqual(
      expect.arrayContaining([
        jurisdictionRuleQueryKeys.lists(),
        jurisdictionRuleQueryKeys.details(),
        jurisdictionCoverageQueryKeys.all,
      ])
    )
  }

  it("on success and on refusal, for every write", async () => {
    const draft = correctionSubmission(permitDraft, correctionFormFrom(permitDraft)).body!
    const writes = [
      { options: (c: QueryClient) => reviewRuleMutation(c, permitDraft.id), body: { expected_content_sha256: permitDraft.content_sha256 } },
      { options: (c: QueryClient) => withdrawRuleMutation(c, permitDraft.id), body: { reason: "Wrong page." } },
      { options: (c: QueryClient) => proposeRuleMutation(c), body: draft },
    ]
    for (const status of [200, 409]) {
      for (const write of writes) {
        const client = newClient()
        const spy = vi.spyOn(client, "invalidateQueries")
        respond = () => json(status, status === 200 ? { rule: permitDraft, coverage: {} } : { type: "conflict", message: "x" })
        const observer = new MutationObserver(client, write.options(client) as never)
        await observer.mutate(write.body as never).catch(() => undefined)
        expectInvalidated(spy)
      }
    }
  })

  it("the lists and coverage refetch even when no screen shows them", async () => {
    const client = newClient()
    client.setQueryDefaults(jurisdictionRuleQueryKeys.lists(), {
      queryFn: () => mocks.sdkFetch("/admin/jurisdiction-rules"),
    })
    client.setQueryDefaults(jurisdictionCoverageQueryKeys.all, {
      queryFn: () => mocks.sdkFetch("/admin/jurisdiction-coverage"),
    })
    // Cached, with no observer: nothing on screen shows them.
    client.setQueryData(jurisdictionRuleQueryKeys.list(undefined), { rules: [], count: 0 })
    client.setQueryData(jurisdictionCoverageQueryKeys.list({ program: "home_based_food" }), { jurisdictions: [] })
    respond = () => json(200, { rule: permitDraft, superseded_rule_id: null, coverage: {} })
    const observer = new MutationObserver(client, reviewRuleMutation(client, permitDraft.id))
    await observer.mutate({ expected_content_sha256: permitDraft.content_sha256 })
    expect(calls.map((c) => `${c.via} ${c.method} ${c.url}`)).toEqual([
      `fetch POST https://api.example.test/admin/jurisdiction-rules/${permitDraft.id}/review`,
      "sdk GET /admin/jurisdiction-rules",
      "sdk GET /admin/jurisdiction-coverage",
    ])
  })
})
