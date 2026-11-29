import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { queryClient as panelQueryClient } from "@lib/query-client"
import type { AdminJurisdictionRuleResponse, AdminJurisdictionRuleReviewBody } from "@custom-types/jurisdiction-rule"
import {
  RuleRequestError,
  coverageQuery,
  jurisdictionCoverageQueryKeys,
  jurisdictionRuleQueryKeys,
  postRuleAction,
  proposeRuleMutation,
  reviewRuleMutation,
  ruleApiUrl,
  ruleDetailQuery,
  ruleListQuery,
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
  backendUrl: "https://api.example.test",
  getToken: vi.fn<() => Promise<string | null>>(),
  sdkFetch: vi.fn<(path: string, init?: unknown) => Promise<unknown>>(),
}))

vi.mock("@lib/client", () => ({
  get backendUrl() {
    return mocks.backendUrl
  },
  sdk: { client: { getToken: () => mocks.getToken(), fetch: (path: string, init?: unknown) => mocks.sdkFetch(path, init) } },
}))

/** Every network call, in order: the SDK's reads and the writes' own fetch. */
let calls: Array<{
  via: "sdk" | "fetch"
  method: string
  url: string
  body?: unknown
  headers?: Record<string, string>
  credentials?: RequestCredentials
}>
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
        credentials: init.credentials,
      })

      return respond(String(url), init)
    })
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  mocks.backendUrl = "https://api.example.test"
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
        // As the SDK sends a token-authenticated request: no cookies.
        credentials: "omit",
      },
    ])
  })

  it("with no token stored, sends no Authorization header at all", async () => {
    mocks.getToken.mockResolvedValue(null)
    await postRuleAction("/admin/jurisdiction-rules", {})
    expect(calls[0].headers).toEqual({ "content-type": "application/json", accept: "application/json" })
  })

  it("addresses the backend as the SDK does: the page's origin when the URL is empty or '/', and a base path kept", () => {
    vi.stubGlobal("window", { location: { origin: "https://admin.example.test" } })
    for (const empty of ["", "/"]) {
      mocks.backendUrl = empty
      expect(ruleApiUrl("/admin/jurisdiction-rules")).toBe("https://admin.example.test/admin/jurisdiction-rules")
    }
    mocks.backendUrl = "https://api.example.test/medusa/"
    expect(ruleApiUrl("/admin/jurisdiction-rules/jrule_1/review")).toBe(
      "https://api.example.test/medusa/admin/jurisdiction-rules/jrule_1/review"
    )
  })

  it("a 2xx whose body is not JSON is not a success: it throws, typed as unreadable", async () => {
    respond = () => new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } })
    await expect(postRuleAction("/admin/jurisdiction-rules/jrule_1/review", {})).rejects.toMatchObject({
      status: 200,
      type: "unreadable_response",
    })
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

  it("a refusal with no JSON body still says its status, and is marked as not the backend's", async () => {
    respond = () => new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" })
    await expect(postRuleAction("/admin/jurisdiction-rules", {})).rejects.toMatchObject({
      status: 502,
      type: null,
      message: "Bad Gateway",
      jsonBody: false,
    })
    respond = () => new Response("<html>Forbidden</html>", { status: 403, statusText: "Forbidden", headers: { "content-type": "text/html" } })
    await expect(postRuleAction("/admin/jurisdiction-rules/jrule_1/review", {})).rejects.toMatchObject({ status: 403, jsonBody: false })
    respond = () => json(403, { type: "not_a_reviewer", message: "Your admin login is not on the reviewer list." })
    await expect(postRuleAction("/admin/jurisdiction-rules/jrule_1/review", {})).rejects.toMatchObject({
      status: 403,
      type: "not_a_reviewer",
      jsonBody: true,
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

/**
 * What the screens read is asked for again when a screen mounts, and the
 * detail of a version is asked for again whenever it is shown, so a version
 * reached by a history link is not the copy cached up to 90 seconds earlier.
 */
describe("reads", () => {
  const observe = async (client: QueryClient, options: object) => {
    const observer = new QueryObserver(client, options as never)
    const unsubscribe = observer.subscribe(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))

    return { observer, unsubscribe }
  }
  const seed = (client: QueryClient) => {
    client.setQueryData(ruleListQuery().queryKey, { rules: [], count: 0 })
    client.setQueryData(coverageQuery().queryKey, { program: "home_based_food", jurisdictions: [], count: 0 })
    client.setQueryData(ruleDetailQuery("jrule_a").queryKey, { rule: permitDraft, history: [], sources: [] })
    client.setQueryData(ruleDetailQuery("jrule_b").queryKey, { rule: permitDraft, history: [], sources: [] })
  }

  it("the list, the coverage and the detail refetch when their screen mounts, even with fresh data cached", async () => {
    const client = newClient()
    seed(client)
    for (const options of [ruleListQuery(), coverageQuery(), ruleDetailQuery("jrule_a")]) {
      const { unsubscribe } = await observe(client, options)
      unsubscribe()
    }
    expect(calls.map((c) => `${c.via} ${c.url}`)).toEqual([
      "sdk /admin/jurisdiction-rules",
      "sdk /admin/jurisdiction-coverage",
      "sdk /admin/jurisdiction-rules/jrule_a",
    ])
  })

  it("moving to another cached version inside the screen asks the server again", async () => {
    const client = newClient()
    seed(client)
    const { observer, unsubscribe } = await observe(client, ruleDetailQuery("jrule_a"))
    calls = []
    observer.setOptions(ruleDetailQuery("jrule_b") as never)
    await new Promise((resolve) => setTimeout(resolve, 0))
    unsubscribe()
    expect(calls.map((c) => c.url)).toEqual(["/admin/jurisdiction-rules/jrule_b"])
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

  /** Its button stays disabled until the page shows what the write changed. */
  it("a write stays pending until the refetch it starts has finished", async () => {
    const client = newClient()
    let finished = false
    client.setQueryDefaults(jurisdictionRuleQueryKeys.lists(), {
      queryFn: () => new Promise((resolve) => setTimeout(() => ((finished = true), resolve({ rules: [], count: 0 })), 30)),
    })
    client.setQueryData(jurisdictionRuleQueryKeys.list(undefined), { rules: [], count: 0 })
    respond = () => json(200, { rule: permitDraft, superseded_rule_id: null, coverage: {} })
    const observer = new MutationObserver(client, reviewRuleMutation(client, permitDraft.id))
    await observer.mutate({ expected_content_sha256: permitDraft.content_sha256 })
    expect(finished).toBe(true)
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
