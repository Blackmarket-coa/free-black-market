import { Modules } from "@medusajs/framework/utils"
import { PORTAL_BUILD_MODULE } from "../../../../modules/portal-build"
import { parsePortalAnswers } from "../../../../modules/portal-build/answers"
import { decide, decisionDigest } from "../../../../modules/portal-build/decide"
import { LOGIN_UNLINKED, requireLivePortalLogin } from "../_middlewares"
import { GET as getBuild, PUT as putBuild, REVISION_CONFLICT_MESSAGE } from "../build/route"
import { POST as applyBuild } from "../build/apply/route"
import { GET as getContext } from "../context/route"
import { parseApplyBody, parseSaveDraftBody, readIdempotencyKey } from "../validators"

jest.mock("../../../../shared/portal-context", () => ({
  buildPortalContext: jest.fn(async (_scope: unknown, input: unknown) => ({ contract: "unified-portal-v1", echo: input })),
}))

/**
 * The portal routes' own answers (docs/contracts/unified-portal-v1.md §2–§5,
 * §10), with the module service stood in: every status and body the routes
 * write themselves, and the live-login check. The service's behaviour on
 * Postgres is integration-tests/http/portal-build-module.spec.ts; the routes
 * end to end are store-portal-build.spec.ts and store-portal-context.spec.ts.
 */
type Res = { statusCode: number; body: unknown; status(code: number): Res; json(body: unknown): Res }
const response = (): Res => {
  const res: Res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      res.statusCode = code
      return res
    },
    json(body) {
      res.body = body
      return res
    },
  }
  return res
}

const NOW = new Date("2026-11-22T10:00:00Z")
const SELLER_ANSWERS = { goals: { main: "grow_or_make" }, resources: { selected: ["land"] } }
const buildRow = (revision: number, answers: unknown = SELLER_ANSWERS, applied: number | null = null) => ({
  id: "pbld_1",
  customer_id: "cus_1",
  schema_version: 1,
  draft_revision: revision,
  draft_answers: answers,
  applied_version: applied,
  created_at: NOW,
  updated_at: NOW,
})
const versionRow = (version: number) => ({
  id: `pbv_${version}`,
  customer_id: "cus_1",
  version,
  idempotency_key: "k".repeat(16),
  request_fingerprint: "f".repeat(64),
  draft_revision: 1,
  schema_version: 1,
  answers: parsePortalAnswers(SELLER_ANSWERS),
  decision: decide(parsePortalAnswers(SELLER_ANSWERS)),
  created_at: NOW,
})

function serviceStub(overrides: Record<string, jest.Mock> = {}) {
  return {
    retrieveForCustomer: jest.fn(async () => ({ build: buildRow(1), applied: null })),
    saveDraft: jest.fn(),
    applyDraft: jest.fn(),
    listPortalBuildVersions: jest.fn(async () => [versionRow(1)]),
    ...overrides,
  }
}

function request(opts: { service?: unknown; body?: unknown; headers?: Record<string, unknown>; login?: boolean; actor?: string } = {}) {
  const service = opts.service ?? serviceStub()
  return {
    body: opts.body,
    headers: opts.headers ?? {},
    auth_context: { actor_id: opts.actor ?? "cus_1", actor_type: "customer", auth_identity_id: "authid_1" },
    portal_login: opts.login === false ? undefined : { id: "authid_1", app_metadata: { customer_id: "cus_1" } },
    scope: {
      resolve: (key: string) => {
        if (key === PORTAL_BUILD_MODULE) return service
        throw new Error(`unexpected container key in spec: ${key}`)
      },
    },
  } as never
}

const KEY = "0123456789abcdef-key"
const DIGEST = "a".repeat(64)

describe("requireLivePortalLogin", () => {
  const LIVE_CTX = { actor_id: "cus_1", auth_identity_id: "authid_1" }
  const run = async (identity: unknown, ctx: Record<string, unknown> | undefined = LIVE_CTX) => {
    const listAuthIdentities = jest.fn(async () => (identity ? [identity] : []))
    const req = {
      auth_context: ctx,
      scope: {
        resolve: (key: string) => {
          if (key === Modules.AUTH) return { listAuthIdentities }
          throw new Error(`unexpected container key in spec: ${key}`)
        },
      },
    } as Record<string, unknown>
    const res = response()
    const next = jest.fn()
    await requireLivePortalLogin(req as never, res as never, next)
    return { req, res, next, listAuthIdentities }
  }

  it("a login that still links this customer goes through, carrying the identity it read", async () => {
    const { req, res, next, listAuthIdentities } = await run({
      id: "authid_1",
      app_metadata: { customer_id: "cus_1", seller_id: "sel_9" },
      provider_identities: [{ id: "provid_email" }, { id: "provid_other" }],
    })
    expect(listAuthIdentities).toHaveBeenCalledWith({ id: ["authid_1"] }, { relations: ["provider_identities"] })
    expect(next).toHaveBeenCalledTimes(1)
    expect(res.body).toBeUndefined()
    expect(req.portal_login).toEqual({
      id: "authid_1",
      app_metadata: { customer_id: "cus_1", seller_id: "sel_9" },
      provider_identity_ids: ["provid_email", "provid_other"],
    })
  })

  it.each([
    ["the identity is gone (the account was deleted)", null],
    ["the identity no longer links any customer (the profile was unlinked)", { id: "authid_1", app_metadata: { seller_id: "sel_9" } }],
    ["the identity links another customer", { id: "authid_1", app_metadata: { customer_id: "cus_2" } }],
    ["the identity has no app_metadata", { id: "authid_1", app_metadata: null }],
  ])("401 login_unlinked when %s", async (_label, identity) => {
    const { res, next } = await run(identity)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(401)
    expect(res.body).toEqual({ type: "unauthorized", code: "login_unlinked", message: LOGIN_UNLINKED.message })
  })

  it("401 login_unlinked without an actor or an identity on the token, and reads nothing", async () => {
    // `{}` for "no auth_context at all": `undefined` would take the default.
    for (const ctx of [{}, { actor_id: "cus_1" }, { auth_identity_id: "authid_1" }, { actor_id: "", auth_identity_id: "authid_1" }]) {
      const { res, next, listAuthIdentities } = await run({ id: "authid_1", app_metadata: { customer_id: "cus_1" } }, ctx)
      expect(res.statusCode).toBe(401)
      expect(next).not.toHaveBeenCalled()
      expect(listAuthIdentities).not.toHaveBeenCalled()
    }
  })
})

describe("GET /store/portal/context", () => {
  it("answers the context built for the customer and the identity the live-login check read", async () => {
    const res = response()
    await getContext(request(), res as never)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      contract: "unified-portal-v1",
      echo: { customerId: "cus_1", login: { id: "authid_1", app_metadata: { customer_id: "cus_1" } } },
    })
  })

  it("without the live-login check's identity it answers as that check would", async () => {
    const res = response()
    await getContext(request({ login: false }), res as never)
    expect([res.statusCode, res.body]).toEqual([401, LOGIN_UNLINKED])
  })
})

describe("GET /store/portal/build", () => {
  it("answers the draft, a preview computed now, and no applied version", async () => {
    const res = response()
    await getBuild(request(), res as never)
    const answers = parsePortalAnswers(SELLER_ANSWERS)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      build: {
        scope: "member",
        draft: { revision: 1, answers, dropped: [], updated_at: NOW.toISOString() },
        preview: { digest: decisionDigest(decide(answers)), apply_ready: true, missing: [], decision: decide(answers) },
        applied: null,
      },
    })
  })

  it("a customer with no draft gets revision 0, empty answers, and the empty build's preview", async () => {
    const res = response()
    await getBuild(request({ service: serviceStub({ retrieveForCustomer: jest.fn(async () => ({ build: null, applied: null })) }) }), res as never)
    const body = res.body as { build: { draft: unknown; preview: { apply_ready: boolean; missing: string[]; decision: { reasons: Array<{ code: string }> } } } }
    expect(body.build.draft).toEqual({ revision: 0, answers: {}, dropped: [], updated_at: null })
    expect(body.build.preview.apply_ready).toBe(false)
    expect(body.build.preview.missing).toEqual(["goals.main"])
    expect(body.build.preview.decision.reasons.map((r) => r.code)).toEqual(["no_answers"])
  })

  it("a stored draft the vocabulary has partly outgrown: the rest shown, the dropped paths named, the preview from what remains", async () => {
    const stored = { goals: { main: "grow_or_make" }, resources: { selected: ["land", "retired_key"] }, participation: { time: "forever" } }
    const res = response()
    await getBuild(request({ service: serviceStub({ retrieveForCustomer: jest.fn(async () => ({ build: buildRow(2, stored), applied: null })) }) }), res as never)
    const remaining = parsePortalAnswers({ goals: { main: "grow_or_make" }, resources: { selected: ["land"] }, participation: {} })
    const body = res.body as { build: { draft: { answers: unknown; dropped: string[] }; preview: { digest: string } } }
    expect(body.build.draft.answers).toEqual(remaining)
    expect(body.build.draft.dropped).toEqual(["participation.time", "resources.selected"])
    expect(body.build.preview.digest).toBe(decisionDigest(decide(remaining)))
    expect(JSON.stringify(body)).not.toContain("retired_key")
  })

  it("the applied version is the stored snapshot, not a recomputation", async () => {
    const stored = { ...versionRow(2), decision: { ...versionRow(2).decision, destinations: ["build"] } }
    const res = response()
    await getBuild(
      request({ service: serviceStub({ retrieveForCustomer: jest.fn(async () => ({ build: buildRow(3, SELLER_ANSWERS, 2), applied: stored })) }) }),
      res as never
    )
    expect((res.body as { build: { applied: unknown } }).build.applied).toEqual({
      version: 2,
      applied_at: NOW.toISOString(),
      draft_revision: 1,
      answers: stored.answers,
      decision: stored.decision,
    })
  })

  it("reads the token's own actor, after the live-login check", async () => {
    const service = serviceStub()
    await getBuild(request({ service, actor: "cus_77" }), response() as never)
    expect(service.retrieveForCustomer).toHaveBeenCalledWith("cus_77")
    const res = response()
    await getBuild(request({ service, login: false }), res as never)
    expect(res.statusCode).toBe(401)
  })
})

describe("PUT /store/portal/build", () => {
  it("saves canonical answers from the named revision and answers the saved revision's body", async () => {
    const saved = buildRow(4, parsePortalAnswers({ resources: { selected: ["time", "land"] } }), 1)
    const service = serviceStub({ saveDraft: jest.fn(async () => ({ ok: true, build: saved })) })
    const res = response()
    await putBuild(request({ service, body: { base_revision: 3, answers: { resources: { selected: ["time", "land"] } } } }), res as never)
    expect(service.saveDraft).toHaveBeenCalledWith("cus_1", { base_revision: 3, answers: { resources: { selected: ["land", "time"] } } })
    expect(res.statusCode).toBe(200)
    const body = res.body as { build: { draft: { revision: number }; applied: { version: number } } }
    expect(body.build.draft.revision).toBe(4)
    // The saved row's own applied version, read by number: not a re-read of
    // the build, which a later save could already have moved.
    expect(service.retrieveForCustomer).not.toHaveBeenCalled()
    expect(service.listPortalBuildVersions).toHaveBeenCalledWith({ customer_id: "cus_1", version: 1 })
    expect(body.build.applied.version).toBe(1)
  })

  it("answers a stale revision 409 revision_conflict with the current revision, written by the route", async () => {
    const service = serviceStub({ saveDraft: jest.fn(async () => ({ ok: false, reason: "revision_conflict", current_revision: 7 })) })
    const res = response()
    await putBuild(request({ service, body: { base_revision: 3, answers: {} } }), res as never)
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ type: "revision_conflict", message: REVISION_CONFLICT_MESSAGE, current_revision: 7 })
  })

  it("answers 401 login_unlinked when the service refuses the save because the account was deleted", async () => {
    const service = serviceStub({ saveDraft: jest.fn(async () => ({ ok: false, reason: "account_closed" })) })
    const res = response()
    await putBuild(request({ service, body: { base_revision: 1, answers: {} } }), res as never)
    expect([res.statusCode, res.body]).toEqual([401, LOGIN_UNLINKED])
  })

  it.each([
    ["no body", undefined],
    ["an array", []],
    ["an unknown field", { base_revision: 0, answers: {}, customer_id: "cus_2" }],
    ["no answers", { base_revision: 0 }],
    ["a fractional revision", { base_revision: 1.5, answers: {} }],
    ["a negative revision", { base_revision: -1, answers: {} }],
    ["a revision as a string", { base_revision: "1", answers: {} }],
    ["answers the schema refuses", { base_revision: 0, answers: { goals: { main: "get_rich" } } }],
  ])("400 invalid_data for %s, and nothing saved", async (_label, body) => {
    const service = serviceStub()
    const res = response()
    await putBuild(request({ service, body }), res as never)
    expect(res.statusCode).toBe(400)
    expect(res.body).toEqual({ type: "invalid_data", message: expect.any(String) })
    expect(service.saveDraft).not.toHaveBeenCalled()
  })

  it("a refusal never quotes what the member typed", async () => {
    const res = response()
    await putBuild(request({ body: { base_revision: 0, answers: { display_name: "Jordan of 14B Elm\n" } } }), res as never)
    expect(res.statusCode).toBe(400)
    expect((res.body as { message: string }).message).toMatch(/^answers\.display_name: /)
    expect(JSON.stringify(res.body)).not.toContain("Jordan")
  })
})

describe("POST /store/portal/build/apply", () => {
  const apply = async (opts: { result?: unknown; headers?: Record<string, unknown>; body?: unknown } = {}) => {
    const service = serviceStub({
      applyDraft: jest.fn(async () => opts.result ?? { ok: true, version: versionRow(1), replayed: false }),
      retrieveForCustomer: jest.fn(async () => ({ build: buildRow(1, SELLER_ANSWERS, 1), applied: versionRow(1) })),
    })
    const res = response()
    await applyBuild(
      request({
        service,
        headers: opts.headers ?? { "idempotency-key": KEY },
        body: opts.body ?? { revision: 1, preview_digest: DIGEST },
      }),
      res as never
    )
    return { res, service }
  }

  it("201 with the build and the version written, passing the key to the service", async () => {
    const { res, service } = await apply()
    expect(service.applyDraft).toHaveBeenCalledWith("cus_1", { revision: 1, preview_digest: DIGEST, idempotency_key: KEY })
    expect(res.statusCode).toBe(201)
    expect(res.body).toMatchObject({ applied: { version: 1, replayed: false }, build: { applied: { version: 1 } } })
  })

  it("without the live-login check's identity: 401 login_unlinked, and the service is not called", async () => {
    const service = serviceStub()
    const res = response()
    await applyBuild(
      request({ service, login: false, headers: { "idempotency-key": KEY }, body: { revision: 1, preview_digest: DIGEST } }),
      res as never
    )
    expect([res.statusCode, res.body]).toEqual([401, LOGIN_UNLINKED])
    expect(service.applyDraft).not.toHaveBeenCalled()
  })

  it("200 for a replay", async () => {
    const { res } = await apply({ result: { ok: true, version: versionRow(1), replayed: true } })
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ applied: { version: 1, replayed: true } })
  })

  it.each([
    [
      "revision_conflict",
      { ok: false, reason: "revision_conflict", current_revision: 5 },
      409,
      { type: "revision_conflict", message: REVISION_CONFLICT_MESSAGE, current_revision: 5 },
    ],
    [
      "idempotency_key_reused",
      { ok: false, reason: "idempotency_key_reused" },
      409,
      { type: "idempotency_key_reused", message: expect.stringContaining("already used") },
    ],
    [
      "preview_changed",
      { ok: false, reason: "preview_changed", preview_digest: "b".repeat(64) },
      409,
      { type: "preview_changed", message: expect.any(String), preview_digest: "b".repeat(64) },
    ],
    [
      "draft_incomplete",
      { ok: false, reason: "draft_incomplete", missing: ["goals.main"] },
      422,
      { type: "draft_incomplete", message: expect.any(String), missing: ["goals.main"] },
    ],
  ])("%s: the route writes the contract's status and body", async (_label, result, status, body) => {
    const { res } = await apply({ result })
    expect(res.statusCode).toBe(status)
    expect(res.body).toEqual(body)
  })

  it.each([
    ["no Idempotency-Key", {}],
    ["an empty key", { "idempotency-key": "" }],
    ["a 15-character key", { "idempotency-key": "k".repeat(15) }],
    ["a key with a space", { "idempotency-key": "key with a space1" }],
    ["two keys", { "idempotency-key": [KEY, KEY] }],
  ])("400 for %s, and the service is not called", async (_label, headers) => {
    const { res, service } = await apply({ headers })
    expect(res.statusCode).toBe(400)
    expect(res.body).toEqual({ type: "invalid_data", message: expect.stringContaining("Idempotency-Key") })
    expect(service.applyDraft).not.toHaveBeenCalled()
  })

  it.each([
    ["an unknown field", { revision: 1, preview_digest: DIGEST, idempotency_key: KEY }],
    ["revision 0", { revision: 0, preview_digest: DIGEST }],
    ["an uppercase digest", { revision: 1, preview_digest: "A".repeat(64) }],
    ["a short digest", { revision: 1, preview_digest: "a".repeat(63) }],
    ["no digest", { revision: 1 }],
  ])("400 for a body with %s", async (_label, body) => {
    const { res, service } = await apply({ body })
    expect(res.statusCode).toBe(400)
    expect(res.body).toEqual({ type: "invalid_data", message: expect.any(String) })
    expect(service.applyDraft).not.toHaveBeenCalled()
  })
})

describe("validators", () => {
  it("parseSaveDraftBody returns canonical answers", () => {
    expect(parseSaveDraftBody({ base_revision: 0, answers: { goals: { others: ["organize", "get_needs_met"] } } })).toEqual({
      ok: true,
      value: { base_revision: 0, answers: { goals: { others: ["get_needs_met", "organize"] } } },
    })
  })

  it("a body with no answers is refused by name", () => {
    expect(parseSaveDraftBody({ base_revision: 0 })).toEqual({ ok: false, message: "answers: is required" })
  })

  it("an envelope refusal names the field, not the value", () => {
    const parsed = parseSaveDraftBody({ base_revision: 0, answers: {}, nickname: "Secret Sam" })
    expect(parsed).toEqual({ ok: false, message: "body: has a field this contract does not define" })
  })

  it("parseApplyBody and readIdempotencyKey accept the contract's shapes", () => {
    expect(parseApplyBody({ revision: 2, preview_digest: DIGEST })).toEqual({ ok: true, value: { revision: 2, preview_digest: DIGEST } })
    expect(readIdempotencyKey({ "idempotency-key": "a".repeat(128) })).toEqual({ ok: true, value: "a".repeat(128) })
    expect(readIdempotencyKey({ "idempotency-key": "a".repeat(129) }).ok).toBe(false)
  })
})
