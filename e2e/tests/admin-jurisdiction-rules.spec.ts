import { expect, test, type Page } from "@playwright/test"

/**
 * The admin panel's Jurisdiction rules screens
 * (`admin-panel/src/routes/jurisdiction-rules`), where the owner signs South
 * Carolina's rules off before `FF_PLATES_V1` goes on for sellers, rendered in
 * a real browser against a mocked backend.
 *
 * The panel's unit runner has no DOM: its specs render the screens
 * server-side and test the rules behind them, so nothing there clicks or
 * types. The independent review of phase 3 broke both sign-off guards without
 * failing a gate (an effect that signed a rule as soon as the names were
 * typed, with no click; a confirmation typed on one draft arriving on another
 * with the button enabled). This spec is what catches those: every scenario
 * types and clicks as a reviewer would and counts what reaches the server.
 *
 * Every `/admin/*` and `/auth/*` call is answered here with `page.route`
 * (nothing reaches a backend), by a stand-in that applies the rule store's own
 * answers: `GET /admin/jurisdiction-rules` (every version, with its
 * standing), `GET /admin/jurisdiction-rules/:id` (`{ rule, history, sources }`),
 * coverage and sources; a sign-off refused 409 `stale_review` unless the
 * version is still the pending draft carrying the hash sent (the service's
 * conditional UPDATE), in the service's words; a withdrawal that needs a
 * reason; a draft that needs a citation. Refusals the stand-in cannot reach
 * on its own (403 not a reviewer, 409 content_hash_mismatch, 400, 401) are
 * forced per test with the backend's own messages
 * (`backend/src/api/admin/jurisdiction-rules/reviewers.ts`, `schema.ts`,
 * `modules/jurisdiction-rules/service.ts`).
 *
 * As in `admin-disputes.spec.ts`, the panel is pointed at its own origin for
 * the API through `window.__MEDUSA_BACKEND_URL__`, which it reads before its
 * build-time backend URL, so the same spec runs against the compose-built
 * panel in CI (ADMIN_URL, port 7000) and against `vite` locally:
 *
 *     cd admin-panel && npx vite --port 5391
 *     cd e2e && ADMIN_URL=http://localhost:5391 npx playwright test admin-jurisdiction-rules
 *
 * Set JURISDICTION_RULES_SMOKE_SCREENSHOTS to a directory to keep a
 * screenshot of each step there; otherwise they go to the test's output
 * directory.
 */

const ADMIN = process.env.ADMIN_URL || "http://localhost:7000"
const ORIGIN = new URL(ADMIN).origin

test.use({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 })

/** A stand-in for the stored login token: not a credential, and built so no scanner reads it as one. */
const fakeAdminToken = () => ["e2e", "admin", "token", "not", "a", "secret"].join("-")

// ==================== The rules on file ====================

const FS_ID = "jsrc_fact_sheet"
const FAQ_ID = "jsrc_faq"
const FACT_SHEET = {
  issuer: "South Carolina Department of Agriculture",
  title: "Home-Based Food Production (Cottage Law)",
  url: "https://agriculture.sc.gov/retail-food-safety",
  document_id: "CPD Form #2210",
  document_date: "2026-05-01",
  document_date_note: "Printed in the footer as 5/1/26.",
  retrieved_at: "2026-11-17",
  archive_ref: "docs/sources/us-sc/scda-cpd-2210-home-based-food-production-2026-05-01.pdf",
  notes: "One-page fact sheet.",
}
const FAQ = {
  issuer: "South Carolina Department of Agriculture",
  title: "Are you interested in selling food out of your home?",
  url: "https://agriculture.sc.gov/wp-content/uploads/2025/07/RF_SellingFoodFromHomeFAQ2025.pdf",
  document_id: null,
  document_date: null,
  document_date_note: "No date or form number is printed on the document.",
  retrieved_at: "2026-11-17",
  archive_ref: "docs/sources/us-sc/scda-selling-food-from-home-faq-2025.pdf",
  notes: null,
}
const FS_SHA = "b19c9924721c9219b54f6c859e4733b97e8ad86caa7b29c13df0d8647fe7712c"
const FAQ_SHA = "f1f6d6f95464188b0cbf261731f562422823dced8eda993fd7a7faeb34a3ef61"
const STATEMENT =
  "PROCESSED AND PREPARED BY A HOME-BASED FOOD PRODUCTION OPERATION THAT IS NOT SUBJECT TO SOUTH CAROLINA’S FOOD SAFETY REGULATIONS."
const hash = (digit: string) => digit.repeat(64)

type Citation = { source_id: string; source_sha256: string; source: typeof FACT_SHEET | typeof FAQ; locator: string; quote: string | null }
type Standing = "pending_draft" | "reviewed_in_force" | "superseded" | "withdrawn"
type Rule = {
  id: string
  jurisdiction_code: string
  program: string
  rule_key: string
  version: number
  kind: string
  value: unknown
  display_text: string
  citations: Citation[]
  effective_from: string | null
  effective_note: string | null
  content_sha256: string
  proposed_by_user_id: string | null
  review_status: "draft" | "reviewed"
  reviewed_by_user_id: string | null
  reviewer_name: string | null
  reviewer_email: string | null
  reviewed_at: string | null
  review_note: string | null
  superseded_by_rule_id: string | null
  superseded_at: string | null
  withdrawn_at: string | null
  withdrawn_by_user_id: string | null
  withdrawn_reason: string | null
  created_at: string
  updated_at: string
  standing: Standing
}

const fsCite = (locator: string, quote: string | null): Citation => ({ source_id: FS_ID, source_sha256: FS_SHA, source: FACT_SHEET, locator, quote })
const faqCite = (locator: string, quote: string | null): Citation => ({ source_id: FAQ_ID, source_sha256: FAQ_SHA, source: FAQ, locator, quote })
const statementCite = fsCite(
  'Section "Labeling", item 4',
  "A statement printed in all capital letters and in a color that provides a clear contrast to the background that reads: " + STATEMENT
)

const CREATED = "2026-11-18T15:00:00.000Z"
const draftRow = {
  jurisdiction_code: "US-SC",
  program: "home_based_food",
  value: null,
  effective_from: null,
  effective_note: "Neither source states when this took effect.",
  proposed_by_user_id: null,
  review_status: "draft" as const,
  reviewed_by_user_id: null,
  reviewer_name: null,
  reviewer_email: null,
  reviewed_at: null,
  review_note: null,
  superseded_by_rule_id: null,
  superseded_at: null,
  withdrawn_at: null,
  withdrawn_by_user_id: null,
  withdrawn_reason: null,
  created_at: CREATED,
  updated_at: CREATED,
}
const reviewedBy = {
  review_status: "reviewed" as const,
  reviewed_by_user_id: "user_owner",
  reviewer_name: "Pat Owner",
  reviewer_email: "owner@example.test",
  reviewed_at: "2026-11-20T17:30:00.000Z",
}

const PERMIT_TEXT =
  "A home-based food producer is not required to obtain a retail food permit from the South Carolina Department of Agriculture (SCDA)."

function seedRules(): Rule[] {
  return [
    {
      ...draftRow,
      id: "jrule_permit_v1",
      rule_key: "permit.retail_food_permit",
      version: 1,
      kind: "fact",
      value: { retail_food_permit_required: false },
      display_text: PERMIT_TEXT,
      citations: [
        fsCite(
          'Section "What is home-based food production?", second sentence',
          "Home-based food producers are not required to obtain a retail food permit from the South Carolina Department of Agriculture."
        ),
        faqCite(
          "Page 1, answer to the first question, fourth paragraph",
          "The Home-based Food Production Law, also commonly referred to as the “Cottage Law” allows for certain foods that do not require time or temperature control to be sold without inspection or a permit."
        ),
      ],
      content_sha256: hash("4"),
      standing: "pending_draft",
    },
    {
      ...draftRow,
      ...reviewedBy,
      id: "jrule_statement_v1",
      rule_key: "label.statement",
      version: 1,
      kind: "requirement",
      display_text: "The label must carry this statement: " + STATEMENT,
      citations: [statementCite],
      content_sha256: hash("1"),
      reviewed_at: "2026-11-19T10:00:00.000Z",
      superseded_by_rule_id: "jrule_statement_v2",
      superseded_at: "2026-11-20T17:30:00.000Z",
      standing: "superseded",
    },
    {
      ...draftRow,
      ...reviewedBy,
      id: "jrule_statement_v2",
      rule_key: "label.statement",
      version: 2,
      kind: "requirement",
      display_text:
        "The label must carry this statement, printed in all capital letters and in a color that clearly contrasts with the background: " +
        STATEMENT,
      citations: [statementCite],
      content_sha256: hash("2"),
      proposed_by_user_id: "user_editor",
      review_note: "Checked against the fact sheet.",
      standing: "reviewed_in_force",
    },
    {
      ...draftRow,
      id: "jrule_statement_v3",
      rule_key: "label.statement",
      version: 3,
      kind: "requirement",
      display_text:
        "The label must carry this statement, in all capital letters and in a color that clearly contrasts with its background: " +
        STATEMENT,
      citations: [statementCite],
      content_sha256: hash("3"),
      proposed_by_user_id: "user_editor",
      created_at: "2026-11-21T09:00:00.000Z",
      standing: "pending_draft",
    },
    {
      ...draftRow,
      id: "jrule_cap_v1",
      rule_key: "sales.annual_cap",
      version: 1,
      kind: "not_stated",
      display_text: "Neither source names an annual sales cap.",
      citations: [fsCite("Whole document (1 page), read in full", null), faqCite("Whole document (2 pages), read in full", null)],
      content_sha256: hash("5"),
      standing: "pending_draft",
    },
    {
      ...draftRow,
      id: "jrule_health_v1",
      rule_key: "claims.health",
      version: 1,
      kind: "prohibition",
      display_text: "No health claims may be made about food produced in a home-based food operation.",
      citations: [
        fsCite(
          'Section "Labeling", closing sentence',
          "No health claims may be made in association with foods produced in a home-based food operation."
        ),
      ],
      content_sha256: hash("6"),
      standing: "pending_draft",
    },
  ]
}

const REQUIRED = ["permit.retail_food_permit", "label.statement", "claims.health", "sales.annual_cap"]
const SOURCES = [
  { id: FS_ID, jurisdiction_code: "US-SC", ...FACT_SHEET, content_sha256: FS_SHA, created_at: CREATED, updated_at: CREATED },
  { id: FAQ_ID, jurisdiction_code: "US-SC", ...FAQ, content_sha256: FAQ_SHA, created_at: CREATED, updated_at: CREATED },
]

// The backend's own refusals, as the routes send them.
const NOT_A_REVIEWER =
  "Your admin login is not on the reviewer list (JURISDICTION_RULE_REVIEWER_USER_IDS, matched by admin user id)."
const HASH_MISMATCH =
  "Not marked reviewed: this version's stored text no longer matches its stored hash, so it is not the text that was written. Withdraw it and propose the wording again."

type Forced = { status: number; body: Record<string, unknown> }
type Gate = { promise: Promise<void>; release: () => void }

/** A promise the test resolves when it is ready: holds an answer without a clock. */
function gate(): Gate {
  let release: () => void = () => {}
  const promise = new Promise<void>((resolve) => (release = resolve))

  return { promise, release }
}
type Sent = { method: string; path: string; body: unknown; authorization: string | null; cookie: string | null; contentType: string | null }

/**
 * A stand-in for the rule store and its admin routes. State per version;
 * records every request to a jurisdiction route and every unanswered call.
 */
async function mockBackend(page: Page) {
  const rules = new Map(seedRules().map((r) => [r.id, r]))
  const sent: Sent[] = []
  const unexpected: string[] = []
  const api = {
    rules,
    sent,
    unexpected,
    /** Answer the next sign-offs with this instead of the store's own rule. */
    forceReview: null as null | ((rule: Rule | undefined, body: Record<string, unknown>) => Forced | null),
    /** Answer the next withdrawals with this instead of the store's own rule. */
    forceWithdraw: null as null | (() => Forced | null),
    /** Serve a version's detail through this (a row altered in the database). */
    detailAs: null as null | ((rule: Rule) => Rule),
    /** Every read of these versions fails: "abort" drops the connection, a number answers with that status. */
    failDetail: new Map<string, "abort" | number>(),
    writeGate: null as Gate | null,
    detailGates: new Map<string, Gate>(),
    /** Hold every write's answer until the returned function is called. */
    holdWrites: () => {
      const g = gate()
      api.writeGate = g

      return () => {
        api.writeGate = null
        g.release()
      }
    },
    /** Hold the next reads of one version until the returned function is called. */
    holdDetail: (id: string) => {
      const g = gate()
      api.detailGates.set(id, g)

      return () => {
        api.detailGates.delete(id)
        g.release()
      }
    },
    posts: () => sent.filter((s) => s.method === "POST"),
    detailReads: (id: string) => sent.filter((s) => s.method === "GET" && s.path === `/admin/jurisdiction-rules/${id}`).length,
    listReads: () => sent.filter((s) => s.method === "GET" && s.path.startsWith("/admin/jurisdiction-rules") && !/rules\//.test(s.path)).length,
    coverageReads: () => sent.filter((s) => s.method === "GET" && s.path.startsWith("/admin/jurisdiction-coverage")).length,
  }
  const sorted = () => [...rules.values()].sort((a, b) => a.rule_key.localeCompare(b.rule_key) || b.version - a.version)
  const coverage = () => {
    const missing = REQUIRED.filter((k) => ![...rules.values()].some((r) => r.rule_key === k && r.standing === "reviewed_in_force"))

    return {
      jurisdiction_code: "US-SC",
      jurisdiction_name: "South Carolina",
      program: "home_based_food",
      opened: true,
      status: missing.length === 0 ? "covered" : "draft",
      status_changed_at: CREATED,
      required_rule_keys: REQUIRED,
      required_keys_not_reviewed: missing,
    }
  }
  const coverageRecord = () => ({ id: "jcov_sc", jurisdiction_code: "US-SC", program: "home_based_food", status: coverage().status, required_rule_keys: REQUIRED, status_changed_at: CREATED })
  const row = (rule: Rule) => {
    const { standing: _standing, ...stored } = rule

    return stored
  }

  await page.addInitScript((token) => {
    ;(window as unknown as { __MEDUSA_BACKEND_URL__: string }).__MEDUSA_BACKEND_URL__ = window.location.origin
    try {
      window.localStorage.setItem("medusa_auth_token", token)
    } catch {
      // A page without storage just sends no token.
    }
  }, fakeAdminToken())

  await page.route(
    (url) => url.origin === ORIGIN && /^\/(admin|auth)\//.test(url.pathname),
    async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      const method = req.method()
      let body: Record<string, unknown> = {}
      try {
        body = (req.postDataJSON() ?? {}) as Record<string, unknown>
      } catch {
        body = {}
      }
      // Recorded before anything is awaited, so the list keeps the order the page sent the requests in.
      const record: Sent = { method, path, body, authorization: null, cookie: null, contentType: null }
      if (/^\/admin\/jurisdiction-/.test(path)) sent.push(record)
      const headers = await req.allHeaders()
      Object.assign(record, { authorization: headers["authorization"] ?? null, cookie: headers["cookie"] ?? null, contentType: headers["content-type"] ?? null })
      const json = async (payload: unknown, status = 200) => {
        if (method === "POST" && api.writeGate) await api.writeGate.promise

        return route.fulfill({ status, json: payload })
      }

      if (path === "/admin/users/me") {
        return json({ user: { id: "user_ops", email: "ops@example.com", first_name: "Ops", last_name: "Admin", metadata: {} } })
      }
      if (path === "/admin/stores") {
        return json({ stores: [{ id: "store_1", name: "Free Black Market", supported_currencies: [{ currency_code: "usd", is_default: true }], metadata: {} }], count: 1, offset: 0, limit: 50 })
      }

      if (path === "/admin/jurisdiction-rules" && method === "GET") return json({ rules: sorted(), count: rules.size })
      if (path === "/admin/jurisdiction-coverage" && method === "GET") {
        return json({
          program: "home_based_food",
          jurisdictions: [
            coverage(),
            { jurisdiction_code: "US-NC", jurisdiction_name: "North Carolina", program: "home_based_food", opened: false, status: "not_covered", status_changed_at: null, required_rule_keys: [], required_keys_not_reviewed: [] },
          ],
          count: 2,
        })
      }
      if (path === "/admin/jurisdiction-sources" && method === "GET") return json({ sources: SOURCES, count: SOURCES.length })

      const one = path.match(/^\/admin\/jurisdiction-rules\/([^/]+)(?:\/(review|withdraw))?$/)
      if (one) {
        const id = decodeURIComponent(one[1])
        const rule = rules.get(id)
        if (!one[2] && method === "GET") {
          const failure = api.failDetail.get(id)
          if (failure === "abort") return route.abort("connectionreset")
          if (typeof failure === "number") return route.fulfill({ status: failure, json: { type: "unknown_error", message: "An unknown error occurred." } })
          const held = api.detailGates.get(id)
          if (held) await held.promise
          if (!rule) return json({ type: "not_found", message: "No such rule version." }, 404)
          const shown = api.detailAs ? api.detailAs(rule) : rule

          return json({ rule: shown, history: sorted().filter((r) => r.rule_key === rule.rule_key), sources: SOURCES })
        }
        if (one[2] === "review" && method === "POST") {
          const forced = api.forceReview?.(rule, body)
          if (forced) return json(forced.body, forced.status)
          if (!rule) return json({ type: "not_found", message: "No such rule version." }, 404)
          if (!/^[0-9a-f]{64}$/.test(String(body.expected_content_sha256))) {
            return json({ type: "invalid_request", message: "Invalid request", errors: { formErrors: [], fieldErrors: { expected_content_sha256: ["the 64-character lowercase hex hash of the text that was reviewed"] } } }, 400)
          }
          // The service's one conditional UPDATE: still the pending draft, still this hash.
          if (rule.standing !== "pending_draft" || body.expected_content_sha256 !== rule.content_sha256) {
            const why =
              rule.standing === "withdrawn"
                ? "this version was withdrawn"
                : rule.standing === "superseded"
                  ? "this version was replaced by a later one"
                  : rule.standing === "reviewed_in_force"
                    ? "this version is already reviewed"
                    : "the content hash sent does not match this version: the text on file is not the text that was shown"

            return json({ type: "stale_review", message: `Not marked reviewed: ${why}. Reload the rule.` }, 409)
          }
          let superseded: string | null = null
          for (const other of rules.values()) {
            if (other.rule_key === rule.rule_key && other.id !== rule.id && other.standing === "reviewed_in_force") {
              Object.assign(other, { standing: "superseded", superseded_by_rule_id: rule.id, superseded_at: new Date().toISOString() })
              superseded = other.id
            }
          }
          Object.assign(rule, {
            review_status: "reviewed",
            reviewed_by_user_id: "user_ops",
            reviewer_name: "Ops Admin",
            reviewer_email: "ops@example.com",
            reviewed_at: new Date().toISOString(),
            review_note: typeof body.note === "string" ? body.note : null,
            standing: "reviewed_in_force",
          })

          return json({ rule: row(rule), superseded_rule_id: superseded, coverage: coverageRecord() })
        }
        if (one[2] === "withdraw" && method === "POST") {
          const forced = api.forceWithdraw?.()
          if (forced) return json(forced.body, forced.status)
          if (typeof body.reason !== "string" || !body.reason.trim()) {
            return json({ type: "invalid_request", message: "Invalid request", errors: { formErrors: [], fieldErrors: { reason: ["say why this version is being withdrawn"] } } }, 400)
          }
          if (!rule) return json({ type: "not_found", message: "No such rule version." }, 404)
          if (rule.standing === "withdrawn") return json({ type: "conflict", message: "This version is already withdrawn." }, 409)
          if (rule.standing === "superseded") {
            return json({ type: "conflict", message: "Only a version in force can be withdrawn; this one was replaced by a later version." }, 409)
          }
          Object.assign(rule, { standing: "withdrawn", withdrawn_at: new Date().toISOString(), withdrawn_by_user_id: "user_ops", withdrawn_reason: body.reason.trim() })

          return json({ rule: row(rule), coverage: coverageRecord() })
        }
      }
      if (path === "/admin/jurisdiction-rules" && method === "POST") {
        const citations = Array.isArray(body.citations) ? (body.citations as Array<Record<string, unknown>>) : []
        if (citations.length === 0) {
          return json({ type: "invalid_request", message: "This is not a usable rule draft.", errors: ["a rule needs at least one citation: the source document and where in it to look"] }, 400)
        }
        const key = String(body.rule_key)
        const versions = sorted().filter((r) => r.rule_key === key)
        const next = Math.max(0, ...versions.map((r) => r.version)) + 1
        const id = `jrule_${key.replace(/\W/g, "_")}_v${next}`
        let supersededDraft: string | null = null
        for (const v of versions) {
          if (v.standing === "pending_draft") {
            Object.assign(v, { standing: "superseded", superseded_by_rule_id: id, superseded_at: new Date().toISOString() })
            supersededDraft = v.id
          }
        }
        const created: Rule = {
          ...draftRow,
          id,
          rule_key: key,
          version: next,
          kind: String(body.kind),
          value: body.value ?? null,
          display_text: String(body.display_text),
          citations: citations.map((c) => ({
            source_id: String(c.source_id),
            source_sha256: c.source_id === FS_ID ? FS_SHA : FAQ_SHA,
            source: c.source_id === FS_ID ? FACT_SHEET : FAQ,
            locator: String(c.locator),
            quote: typeof c.quote === "string" ? c.quote : null,
          })),
          effective_from: (body.effective_from as string | null) ?? null,
          effective_note: (body.effective_note as string | null) ?? null,
          content_sha256: hash("9"),
          proposed_by_user_id: "user_ops",
          created_at: new Date().toISOString(),
          standing: "pending_draft",
        }
        rules.set(id, created)

        return json({ rule: row(created), superseded_draft_id: supersededDraft, coverage: coverageRecord() }, 201)
      }

      // Everything else the shell asks for on load (notifications, the
      // search palette's prefetch): an empty list under the resource's name.
      if (method === "GET") {
        const resource = path.split("/").pop() ?? ""
        const k = resource.replace(/-/g, "_")

        return json({ [k]: [], [resource.split("-").pop() ?? k]: [], count: 0, offset: 0, limit: 0 })
      }
      unexpected.push(`${method} ${path}`)

      return json({ message: "not mocked" }, 500)
    }
  )

  return api
}

/**
 * Fail the test on anything the page throws, and on anything it logs as an
 * error: React reports a duplicate key, which duplicates or drops children,
 * only as a console error. Two kinds of line are not faults: the browser's
 * own line for a request the test drops on purpose ("Failed to load
 * resource", net::ERR_*), and the panel's development-only log of every
 * failed query or mutation (`lib/query-client.ts`: "Query error", "Mutation
 * error"), which a refusal is meant to produce.
 */
function watchErrors(page: Page) {
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource|net::ERR_|^(Query|Mutation) error/.test(m.text())) {
      errors.push(`console.error: ${m.text().slice(0, 300)}`)
    }
  })

  return errors
}

async function shot(page: Page, name: string) {
  const dir = process.env.JURISDICTION_RULES_SMOKE_SCREENSHOTS
  const path = dir ? `${dir}/${name}.png` : test.info().outputPath(`${name}.png`)
  await page.waitForTimeout(400)
  await page.screenshot({ path })
}

const markReviewed = (page: Page) => page.getByTestId("mark-reviewed")
const header = (page: Page) => page.locator("h1").first().locator("xpath=..")
const refusal = (page: Page) => page.locator('[role="alert"]').filter({ has: page.getByTestId("refusal-message") })
const success = (page: Page, text: string | RegExp = /.+/) => page.locator('[data-outcome="success"]').filter({ hasText: text })
const toast = (page: Page, text: string | RegExp) => page.locator("[data-sonner-toast]").filter({ hasText: text })

async function openDetail(page: Page, id: string) {
  await page.goto(`${ADMIN}/jurisdiction-rules/${id}`)
  await expect(page.getByTestId("content-hash")).toBeVisible()
}

async function nameBoth(page: Page) {
  // Case and spacing differ from the printed names on purpose: the match ignores both.
  await page.locator(`#confirm-${FS_ID}`).fill("  cpd   form #2210 ")
  await page.locator(`#confirm-${FAQ_ID}`).fill("are you interested in selling food out of your home?")
}

/** Two clicks in one task, before React can render the button disabled. */
async function doubleClick(page: Page, testId: string) {
  await page.evaluate((id) => {
    const button = document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
    button?.click()
    button?.click()
  }, testId)
}

test.describe("admin Jurisdiction rules screens", () => {
  test("the list groups rules by state and program, with coverage, the versions in force, and history", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)

    await page.goto(`${ADMIN}/jurisdiction-rules`)
    await expect(page.getByRole("heading", { name: "Jurisdiction rules" })).toBeVisible()
    await expect(page.locator('a[href="/jurisdiction-rules"]').first()).toBeVisible()
    await expect(page.getByRole("heading", { name: "South Carolina (US-SC) · Home-based food" })).toBeVisible()
    await expect(page.getByText("3 of 4 required rules have no reviewed version in force.")).toBeVisible()

    const rows = page.locator("table tbody tr")
    // Versions in force: v3 (the draft correcting v2) and v2, the permit, health and cap drafts. v1 is history.
    await expect(rows).toHaveCount(5)
    await expect(page.locator('tr[data-standing="superseded"]')).toHaveCount(0)
    const statement = rows.filter({ hasText: "label.statement" })
    await expect(statement.filter({ hasText: "v2" })).toContainText("Reviewed, in force")
    await expect(statement.filter({ hasText: "v2" })).toContainText("Correction pending")
    await expect(statement.filter({ hasText: "v2" })).toContainText("Pat Owner <owner@example.test>")
    const permit = rows.filter({ hasText: "permit.retail_food_permit" })
    await expect(permit).toContainText("CPD Form #2210 · 2026-05-01")
    await expect(permit).toContainText("Are you interested in selling food out of your home? · not stated")
    await expect(permit).toContainText("Not reviewed")
    await shot(page, "01-list")

    await page.getByRole("button", { name: "Show history" }).click()
    await expect(page).toHaveURL(/history=1$/)
    await expect(rows).toHaveCount(6)
    await expect(page.locator('tr[data-standing="superseded"]')).toContainText("label.statement")

    await permit.getByRole("link", { name: "Open" }).click()
    await expect(page).toHaveURL(/\/jurisdiction-rules\/jrule_permit_v1$/)
    await expect(header(page)).toContainText("Draft, awaiting review")

    expect(api.posts()).toEqual([])
    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a draft shows what the hash covers, and nothing is sent until every document is named and the button is clicked", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    // A cookie for the panel's origin: the sign-off must not carry it (the SDK sends a token, never cookies).
    await page.context().addCookies([{ name: "connect.sid", value: "e2e-cookie", url: ADMIN }])
    await openDetail(page, "jrule_permit_v1")

    // What the hash covers, as stored: the text, the value, the effective date, each citation and its document.
    await expect(page.getByTestId("display-text")).toHaveText(PERMIT_TEXT)
    await expect(page.getByTestId("effective-date")).toHaveText("Effective date: not stated")
    await expect(page.getByText("Neither source states when this took effect.")).toBeVisible()
    await expect(page.getByTestId("content-hash")).toHaveText(hash("4"))
    for (const text of [FS_ID, FAQ_ID, FS_SHA, FAQ_SHA, FACT_SHEET.archive_ref, "retrieved 2026-11-17", "One-page fact sheet.", "Printed in the footer as 5/1/26."]) {
      await expect(page.getByText(text, { exact: false }).first()).toBeVisible()
    }
    await expect(page.getByRole("link", { name: FAQ.url })).toHaveAttribute("rel", "noopener noreferrer")
    await shot(page, "02-draft")

    // Not yet: nothing, a wrong name, one of two, a prefix of the title.
    await expect(markReviewed(page)).toBeDisabled()
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form 2210")
    await expect(markReviewed(page)).toBeDisabled()
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")
    await expect(markReviewed(page)).toBeDisabled()
    await page.locator(`#confirm-${FAQ_ID}`).fill("Are you interested in selling food")
    await expect(markReviewed(page)).toBeDisabled()
    await expect(page.getByText('Type "Are you interested in selling food out of your home?" to confirm')).toBeVisible()
    // A forced click on the disabled button, and Enter in the fields, send nothing.
    await markReviewed(page).click({ force: true })
    await page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-testid="mark-reviewed"]')?.click())
    await page.locator(`#confirm-${FAQ_ID}`).press("Enter")

    // Both named: enabled, and still nothing is sent until the button is clicked.
    await nameBoth(page)
    await page.locator("#review-note").fill("  Read against both PDFs.  ")
    await expect(markReviewed(page)).toBeEnabled()
    await page.locator(`#confirm-${FAQ_ID}`).press("Enter")
    await page.locator("#review-note").press("Enter")
    // A request the page makes only after all that typing (opening the correction form reads the sources):
    // anything the typing had sent would be recorded before it.
    await page.getByRole("button", { name: "Propose correction" }).click()
    await expect.poll(() => api.sent.some((s) => s.path === "/admin/jurisdiction-sources")).toBe(true)
    expect(api.posts()).toEqual([])
    await page.getByRole("button", { name: "Propose correction" }).click()

    const readsBefore = api.detailReads("jrule_permit_v1")
    await markReviewed(page).click()
    await expect(success(page, "Signed off: permit.retail_food_permit, version 1")).toBeVisible()
    await expect(success(page)).toBeInViewport()
    await expect(toast(page, "Signed off: permit.retail_food_permit, version 1")).toBeVisible()
    await shot(page, "03-signed-off")

    // One POST: to this version's route, with the hash the page loaded and the note trimmed; a token, no cookie.
    expect(api.posts()).toEqual([
      {
        method: "POST",
        path: "/admin/jurisdiction-rules/jrule_permit_v1/review",
        body: { expected_content_sha256: hash("4"), note: "Read against both PDFs." },
        authorization: `Bearer ${fakeAdminToken()}`,
        cookie: null,
        contentType: "application/json",
      },
    ])
    // The page shows where the rule stands now: reviewed, no sign-off offered, the record signed.
    await expect(header(page)).toContainText("Reviewed, in force")
    await expect(markReviewed(page)).toHaveCount(0)
    await expect(page.getByText("Ops Admin <ops@example.com>").first()).toBeVisible()
    expect(api.detailReads("jrule_permit_v1")).toBeGreaterThan(readsBefore)

    // Back to the list: asked again, not served from cache.
    const listReads = api.listReads()
    const coverageReads = api.coverageReads()
    await page.getByRole("button", { name: "Back to jurisdiction rules" }).click()
    await expect(page.locator("table tbody tr").filter({ hasText: "permit.retail_food_permit" })).toContainText("Ops Admin <ops@example.com>")
    expect(api.listReads()).toBeGreaterThan(listReads)
    expect(api.coverageReads()).toBeGreaterThan(coverageReads)

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a double click sends one sign-off, and the page claims nothing until the server answers", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    // Every answer to a write waits until the test has made its checks.
    const release = api.holdWrites()
    await openDetail(page, "jrule_permit_v1")
    await nameBoth(page)

    await doubleClick(page, "mark-reviewed")
    await expect.poll(() => api.posts().length).toBe(1)
    await expect(markReviewed(page)).toBeDisabled()
    // In flight: no success, nothing optimistic.
    await expect(header(page)).toContainText("Draft, awaiting review")
    await expect(success(page)).toHaveCount(0)
    await markReviewed(page).click({ force: true })
    release()

    await expect(success(page, "Signed off")).toBeVisible()
    expect(api.posts()).toHaveLength(1)
    await expect(header(page)).toContainText("Reviewed, in force")

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("each refusal shows the backend's message beside the button, once, and no success", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_permit_v1")
    await nameBoth(page)

    const refusals: Array<{ forced: Forced; message: string; title: string; listed?: string }> = [
      {
        forced: { status: 403, body: { type: "not_a_reviewer", message: NOT_A_REVIEWER } },
        message: NOT_A_REVIEWER,
        title: "Not signed off: your login is not accepted as a reviewer",
      },
      {
        forced: { status: 409, body: { type: "content_hash_mismatch", message: HASH_MISMATCH } },
        message: HASH_MISMATCH,
        title: "Not signed off: the stored text no longer matches its hash",
      },
      {
        forced: {
          status: 400,
          body: { type: "invalid_request", message: "Invalid request", errors: { formErrors: [], fieldErrors: { expected_content_sha256: ["the 64-character lowercase hex hash of the text that was reviewed"] } } },
        },
        message: "Invalid request",
        title: "Not signed off: the server refused the request",
        listed: "expected_content_sha256: the 64-character lowercase hex hash of the text that was reviewed",
      },
      {
        forced: { status: 401, body: { message: "Unauthorized" } },
        message: "Unauthorized",
        title: "Not signed off: your session has ended; sign in again",
      },
    ]
    for (const [i, r] of refusals.entries()) {
      api.forceReview = () => r.forced
      await markReviewed(page).click()
      const notice = refusal(page)
      await expect(notice).toContainText(r.title)
      await expect(notice.getByTestId("refusal-message")).toHaveText(r.message)
      if (r.listed) await expect(notice).toContainText(r.listed)
      // Where the click was: not a thousand pixels above it.
      await expect(notice).toBeInViewport()
      await expect(toast(page, r.title)).toBeVisible()
      await expect(success(page)).toHaveCount(0)
      await expect(header(page)).toContainText("Draft, awaiting review")
      expect(api.posts()).toHaveLength(i + 1)
      await shot(page, `04-refused-${r.forced.status}-${i}`)
      // The page refetched the rule; what was typed for this text stands, and the button comes back.
      await expect(markReviewed(page)).toBeEnabled()
    }

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a stale page: the sign-off carries the loaded hash, is refused 409, and the page says to read the rule again", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_statement_v3")
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")

    // Another admin proposes a correction: v3 is superseded on the server, and this page does not know.
    const v3 = api.rules.get("jrule_statement_v3")!
    Object.assign(v3, { standing: "superseded", superseded_by_rule_id: "jrule_statement_v4", superseded_at: new Date().toISOString() })
    api.rules.set("jrule_statement_v4", {
      ...v3,
      id: "jrule_statement_v4",
      version: 4,
      display_text: v3.display_text + " (reworded)",
      content_sha256: hash("7"),
      standing: "pending_draft",
      superseded_by_rule_id: null,
      superseded_at: null,
    })

    await markReviewed(page).click()
    const notice = refusal(page)
    await expect(notice).toContainText("Not signed off: the rule changed after this page loaded it")
    await expect(notice.getByTestId("refusal-message")).toHaveText("Not marked reviewed: this version was replaced by a later one. Reload the rule.")
    await expect(notice).toContainText("Nothing was signed.")
    await expect(notice).toContainText("read it again, against its sources")
    await expect(notice).toBeInViewport()
    expect(api.posts()).toEqual([expect.objectContaining({ path: "/admin/jurisdiction-rules/jrule_statement_v3/review", body: { expected_content_sha256: hash("3") } })])
    // The page now shows v3 as it stands: superseded, with nothing left to sign.
    await expect(header(page)).toContainText("Superseded")
    await expect(markReviewed(page)).toHaveCount(0)
    await expect(success(page)).toHaveCount(0)
    await shot(page, "05-stale")

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("what is typed for one draft never arrives on another", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)

    // Every SC rule cites the same one or two documents, so a carried confirmation would always match.
    await page.goto(`${ADMIN}/jurisdiction-rules`)
    const rows = page.locator("table tbody tr")
    await rows.filter({ hasText: "sales.annual_cap" }).getByRole("link", { name: "Open" }).click()
    await expect(page.getByTestId("content-hash")).toHaveText(hash("5"))
    await page.getByRole("button", { name: "Back to jurisdiction rules" }).click()
    await rows.filter({ hasText: "permit.retail_food_permit" }).getByRole("link", { name: "Open" }).click()
    await expect(page.getByTestId("content-hash")).toHaveText(hash("4"))
    await nameBoth(page)
    await page.locator("#review-note").fill("note for the permit")
    await expect(markReviewed(page)).toBeEnabled()
    // A refusal on the permit draft leaves a notice on its page.
    api.forceReview = () => ({ status: 403, body: { type: "not_a_reviewer", message: NOT_A_REVIEWER } })
    await markReviewed(page).click()
    await expect(refusal(page)).toBeVisible()
    await expect(markReviewed(page)).toBeEnabled()

    // Straight from the permit draft to the annual-cap draft through the tab's history, both in the cache.
    await page.evaluate(() => window.history.go(-2))
    await expect(page).toHaveURL(/jrule_cap_v1$/)
    await expect(page.getByTestId("content-hash")).toHaveText(hash("5"))
    await expect(page.locator(`#confirm-${FS_ID}`)).toHaveValue("")
    await expect(page.locator(`#confirm-${FAQ_ID}`)).toHaveValue("")
    await expect(page.locator("#review-note")).toHaveValue("")
    await expect(markReviewed(page)).toBeDisabled()
    // Nothing of the permit's page came along: not its notice, and no claim that this text changed.
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    await expect(page.getByTestId("text-changed")).toHaveCount(0)
    await markReviewed(page).click({ force: true })

    // And between versions of one rule by its history links, with a withdrawal half written on one.
    await page.goto(`${ADMIN}/jurisdiction-rules/jrule_statement_v3`)
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")
    await page.getByRole("button", { name: "Withdraw", exact: true }).click()
    await page.locator("#withdraw-reason").fill("Reason written for version 3.")
    await page.getByRole("link", { name: "Version 2", exact: true }).click()
    await expect(page.getByText("Version 2 (this page)")).toBeVisible()
    await expect(page.locator("#withdraw-reason")).toHaveCount(0)
    await expect(page.getByTestId("text-changed")).toHaveCount(0)
    await page.getByRole("link", { name: "Version 3", exact: true }).click()
    await expect(page.getByText("Version 3 (this page)")).toBeVisible()
    await expect(page.locator(`#confirm-${FS_ID}`)).toHaveValue("")
    await expect(page.locator("#withdraw-reason")).toHaveCount(0)
    await expect(markReviewed(page)).toBeDisabled()

    // One POST: the refused sign-off on the permit draft. Nothing else was sent; every read since the
    // forced click came after it.
    expect(api.posts().map((p) => p.path)).toEqual(["/admin/jurisdiction-rules/jrule_permit_v1/review"])
    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  /**
   * The backend never rewrites a version's content; this takes a row altered
   * in the database. The page must not let a confirmation typed against one
   * text sign another.
   */
  // At the spec's 1280x900 and at a laptop's 1280x720, where a notice that centred itself pushed the warning off the top.
  for (const height of [900, 720]) {
    test(`the same version coming back with other text clears the confirmation and any open form, and says so in view (1280x${height})`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height })
      const errors = watchErrors(page)
      const api = await mockBackend(page)
      // Two cited documents: the tallest sign-off panel, where the warning is furthest from the notice below.
      await openDetail(page, "jrule_permit_v1")
      await nameBoth(page)
      await page.locator("#review-note").fill("Checked.")
      await page.getByRole("button", { name: "Withdraw", exact: true }).click()
      await page.locator("#withdraw-reason").fill("Reason written against the old text.")

      // From now on the server returns other text and another hash for this id; the first sign-off is refused,
      // and every write, refused or not, refetches the rule.
      api.detailAs = (rule) =>
        rule.id === "jrule_permit_v1" ? { ...rule, display_text: "A retail food permit is required for every food.", content_sha256: hash("e") } : rule
      api.forceReview = () => ({ status: 403, body: { type: "not_a_reviewer", message: NOT_A_REVIEWER } })
      await markReviewed(page).click()

      await expect(page.getByTestId("display-text")).toHaveText("A retail food permit is required for every food.")
      // Said inside the sign-off panel, above the emptied confirmation, and on screen.
      const changed = page.getByTestId("sign-off").getByTestId("text-changed")
      await expect(changed).toContainText("The text of this version changed while this page was open")
      await expect(changed).toContainText(hash("e").slice(0, 12))
      await expect(changed).toBeInViewport()
      await expect(refusal(page)).toBeInViewport()
      const warningBox = await changed.boundingBox()
      const inputBox = await page.locator(`#confirm-${FS_ID}`).boundingBox()
      expect(warningBox!.y).toBeLessThan(inputBox!.y)
      await expect(page.locator(`#confirm-${FS_ID}`)).toHaveValue("")
      await expect(page.locator(`#confirm-${FAQ_ID}`)).toHaveValue("")
      await expect(page.locator("#review-note")).toHaveValue("")
      await expect(markReviewed(page)).toBeDisabled()
      // The withdrawal written against the old text is gone with it.
      await expect(page.locator("#withdraw-reason")).toHaveCount(0)
      await shot(page, `06-text-changed-${height}`)

      // Signing the new text takes typing the names again, and sends the new hash.
      api.forceReview = null
      api.rules.get("jrule_permit_v1")!.content_sha256 = hash("e")
      await nameBoth(page)
      await markReviewed(page).click()
      await expect(success(page, "Signed off")).toBeVisible()
      expect(api.posts().map((p) => p.body)).toEqual([
        { expected_content_sha256: hash("4"), note: "Checked." },
        { expected_content_sha256: hash("e") },
      ])

      expect(errors).toEqual([])
      expect(api.unexpected).toEqual([])
    })
  }

  test("while the rule is being fetched again it cannot be signed off, even fully confirmed", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_permit_v1")
    await nameBoth(page)
    await expect(markReviewed(page)).toBeEnabled()

    // A refused withdrawal refetches the rule; that read is held until the checks are made.
    const release = api.holdDetail("jrule_permit_v1")
    api.forceWithdraw = () => ({ status: 409, body: { type: "conflict", message: "This version is already withdrawn." } })
    await page.getByRole("button", { name: "Withdraw", exact: true }).click()
    await page.locator("#withdraw-reason").fill("Wrong page cited.")
    await page.getByTestId("withdraw").click()
    await expect.poll(() => api.detailReads("jrule_permit_v1")).toBe(2)

    await expect(markReviewed(page)).toBeDisabled()
    await expect(page.getByText("Checking the rule with the server before it can be signed off…")).toBeVisible()
    await markReviewed(page).click({ force: true })
    await page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-testid="mark-reviewed"]')?.click())

    release()
    // The read answered with the same text: what was typed stands, and the sign-off comes back.
    await expect(markReviewed(page)).toBeEnabled()
    await expect(page.getByText("Checking the rule with the server before it can be signed off…")).toHaveCount(0)
    expect(api.posts().map((p) => p.path)).toEqual(["/admin/jurisdiction-rules/jrule_permit_v1/withdraw"])

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("moving between versions asks the server again, and offers no cached copy for sign-off", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_statement_v3")
    expect(api.detailReads("jrule_statement_v3")).toBe(1)

    await page.getByRole("link", { name: "Version 2", exact: true }).click()
    await expect(page.getByText("Version 2 (this page)")).toBeVisible()
    // Meanwhile another admin withdraws v3.
    Object.assign(api.rules.get("jrule_statement_v3")!, {
      standing: "withdrawn",
      withdrawn_at: new Date().toISOString(),
      withdrawn_by_user_id: "user_other",
      withdrawn_reason: "Withdrawn elsewhere.",
    })
    await page.getByRole("link", { name: "Version 3", exact: true }).click()
    await expect(page.getByText("Version 3 (this page)")).toBeVisible()

    await expect(header(page)).toContainText("Withdrawn")
    await expect(page.getByText("Reason: Withdrawn elsewhere.")).toBeVisible()
    await expect(markReviewed(page)).toHaveCount(0)
    expect(api.detailReads("jrule_statement_v3")).toBe(2)
    expect(api.posts()).toEqual([])

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("propose a correction and withdraw it: each needs what the backend needs, and each is sent once", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_statement_v2")
    await expect(markReviewed(page)).toHaveCount(0)

    // Withdraw needs a reason.
    await page.getByRole("button", { name: "Withdraw", exact: true }).click()
    await expect(page.getByTestId("withdraw")).toBeDisabled()
    await page.locator("#withdraw-reason").fill("   ")
    await expect(page.getByTestId("withdraw")).toBeDisabled()
    await expect(page.getByText("Say why this version is being withdrawn")).toBeVisible()
    await page.getByRole("button", { name: "Cancel" }).click()

    // A correction of v2: saved as v4 (it replaces v3, the draft waiting), citations required.
    await page.getByRole("button", { name: "Propose correction" }).click()
    await expect(page.getByText("It replaces version 3, the draft now waiting for review.")).toBeVisible()
    // A rule with no citation is not a rule: the last one cannot be removed.
    await expect(page.getByRole("button", { name: "Remove citation 1" })).toBeDisabled()
    await page.locator("#correction-text").fill("The label must carry this statement, in capitals: " + STATEMENT)
    await doubleClick(page, "propose")
    await expect(page).toHaveURL(/jrule_label_statement_v4$/)
    await expect(page.getByText("Version 4 (this page)")).toBeVisible()
    await expect(toast(page, "Draft saved: label.statement, version 4")).toBeVisible()
    const proposed = api.posts()
    expect(proposed).toHaveLength(1)
    expect(proposed[0].path).toBe("/admin/jurisdiction-rules")
    expect(proposed[0].body).toMatchObject({
      jurisdiction_code: "US-SC",
      program: "home_based_food",
      rule_key: "label.statement",
      kind: "requirement",
      display_text: "The label must carry this statement, in capitals: " + STATEMENT,
      citations: [{ source_id: FS_ID, locator: statementCite.locator, quote: statementCite.quote }],
    })
    // The new draft: compared with v3, nothing typed for it, the sign-off closed.
    await expect(page.getByText("Changes from version 3")).toBeVisible()
    await expect(page.locator(`#confirm-${FS_ID}`)).toHaveValue("")
    await expect(markReviewed(page)).toBeDisabled()
    await shot(page, "07-proposed")

    // Withdraw the new draft, with a double click.
    await page.getByRole("button", { name: "Withdraw", exact: true }).click()
    await page.locator("#withdraw-reason").fill("  Wrong wording.  ")
    await doubleClick(page, "withdraw")
    await expect(success(page, "Withdrawn: label.statement, version 4")).toBeVisible()
    await expect(success(page)).toBeInViewport()
    const withdrawals = api.posts().slice(1)
    expect(withdrawals).toEqual([expect.objectContaining({ path: "/admin/jurisdiction-rules/jrule_label_statement_v4/withdraw", body: { reason: "Wrong wording." } })])
    await expect(header(page)).toContainText("Withdrawn")
    await expect(page.getByRole("button", { name: "Propose correction" })).toHaveCount(0)
    await expect(markReviewed(page)).toHaveCount(0)

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a refused draft shows every reason the backend listed", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_health_v1")
    await page.getByRole("button", { name: "Propose correction" }).click()
    await page.locator("#correction-text").fill("No health claims, on any label.")
    // The stand-in refuses a draft the way the backend refuses one citing a source not on file.
    await page.route(
      (url) => url.pathname === "/admin/jurisdiction-rules",
      async (route) => {
        if (route.request().method() !== "POST") return route.fallback()
        api.sent.push({ method: "POST", path: "/admin/jurisdiction-rules", body: route.request().postDataJSON(), authorization: null, cookie: null, contentType: null })

        return route.fulfill({
          status: 400,
          json: { type: "invalid_request", message: "A rule can only cite a source on file for its jurisdiction.", errors: ["citation source jsrc_fact_sheet belongs to US-NC, not US-SC"] },
        })
      }
    )
    await page.getByTestId("propose").click()
    const notice = refusal(page)
    await expect(notice).toContainText("Draft not saved: the server refused the request")
    await expect(notice.getByTestId("refusal-message")).toHaveText("A rule can only cite a source on file for its jurisdiction.")
    await expect(notice).toContainText("citation source jsrc_fact_sheet belongs to US-NC, not US-SC")
    await expect(notice).toBeInViewport()
    await expect(page).toHaveURL(/jrule_health_v1$/)
    expect(api.posts()).toHaveLength(1)

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a lost answer reads 'outcome unknown', and the page shows where the rule stands", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_health_v1")
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")

    // The server records the sign-off and the answer is lost on the way back.
    await page.route(
      (url) => /\/review$/.test(url.pathname),
      async (route) => {
        api.sent.push({ method: "POST", path: new URL(route.request().url()).pathname, body: route.request().postDataJSON(), authorization: null, cookie: null, contentType: null })
        Object.assign(api.rules.get("jrule_health_v1")!, {
          review_status: "reviewed",
          reviewed_by_user_id: "user_ops",
          reviewer_name: "Ops Admin",
          reviewer_email: "ops@example.com",
          reviewed_at: new Date().toISOString(),
          standing: "reviewed_in_force",
        })
        await route.abort("connectionreset")
      }
    )
    await markReviewed(page).click()

    const notice = page.locator('[role="alert"][data-outcome="unknown"]')
    await expect(notice).toContainText("Outcome unknown: no answer came back from the server")
    await expect(notice).toContainText("check whether it reads Reviewed, in force")
    await expect(notice).not.toContainText("Not signed off")
    await expect(notice).toBeInViewport()
    await expect(toast(page, "Outcome unknown")).toBeVisible()
    // The refetch shows what the server did.
    await expect(header(page)).toContainText("Reviewed, in force")
    expect(api.posts()).toHaveLength(1)
    await shot(page, "08-answer-lost")

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  /**
   * The owner must never be left unsure whether a rule was signed. When the
   * refetch that follows a write fails too, the page stays, with the notice
   * of what happened, says it could not refresh, and offers nothing to act on
   * until a refresh succeeds.
   */
  test("the answer and the refresh both lost: the notice stays, the page says it could not refresh, and nothing can be acted on", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_health_v1")
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")

    // The server records the sign-off; its answer is lost, and so is every read of the rule after it.
    await page.route(
      (url) => /\/review$/.test(url.pathname),
      async (route) => {
        api.sent.push({ method: "POST", path: new URL(route.request().url()).pathname, body: route.request().postDataJSON(), authorization: null, cookie: null, contentType: null })
        Object.assign(api.rules.get("jrule_health_v1")!, {
          review_status: "reviewed",
          reviewed_by_user_id: "user_ops",
          reviewer_name: "Ops Admin",
          reviewer_email: "ops@example.com",
          reviewed_at: new Date().toISOString(),
          standing: "reviewed_in_force",
        })
        api.failDetail.set("jrule_health_v1", "abort")
        await route.abort("connectionreset")
      }
    )
    await markReviewed(page).click()

    const unknown = page.locator('[role="alert"][data-outcome="unknown"]')
    await expect(unknown).toContainText("Outcome unknown: no answer came back from the server")
    await expect(unknown).toContainText("check whether it reads Reviewed, in force")
    const failed = page.getByTestId("refresh-failed")
    await expect(failed).toContainText("This page could not refresh the rule and may be out of date")
    await expect(unknown).toBeInViewport()
    await expect(page.getByText("Failed to load the rule")).toHaveCount(0)
    // Nothing on a page that may be out of date can be acted on.
    await expect(markReviewed(page)).toBeDisabled()
    await expect(page.getByText("This page could not refresh the rule, so it cannot be signed off until a refresh succeeds.")).toBeVisible()
    await expect(page.getByRole("button", { name: "Withdraw", exact: true })).toBeDisabled()
    await expect(page.getByRole("button", { name: "Propose correction" })).toBeDisabled()
    await shot(page, "09-answer-and-refresh-lost")

    // The connection is back: trying again shows where the rule stands, and the notice is still there.
    api.failDetail.delete("jrule_health_v1")
    await page.getByTestId("retry-refresh").click()
    await expect(header(page)).toContainText("Reviewed, in force")
    await expect(failed).toHaveCount(0)
    await expect(unknown).toBeVisible()
    expect(api.posts()).toHaveLength(1)

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a sign-off recorded, then a refresh that fails: both are said, and nothing can be acted on until a refresh succeeds", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_health_v1")
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")
    // The sign-off goes through; every read of the rule after it answers 500.
    api.forceReview = () => {
      api.failDetail.set("jrule_health_v1", 500)

      // Not forced: the store's own sign-off.
      return null
    }
    await markReviewed(page).click()

    await expect(success(page, "Signed off: claims.health, version 1")).toBeVisible()
    await expect(success(page)).toBeInViewport()
    const failed = page.getByTestId("refresh-failed")
    await expect(failed).toContainText("This page could not refresh the rule and may be out of date")
    await expect(failed).toContainText("An unknown error occurred.")
    await expect(page.getByText("Failed to load the rule")).toHaveCount(0)
    // The page is the rule as last loaded, says so, and offers nothing.
    await expect(header(page)).toContainText("Draft, awaiting review")
    await expect(markReviewed(page)).toBeDisabled()
    await expect(page.getByRole("button", { name: "Withdraw", exact: true })).toBeDisabled()
    await expect(page.getByRole("button", { name: "Propose correction" })).toBeDisabled()
    await shot(page, "10-signed-then-refresh-500")

    api.failDetail.delete("jrule_health_v1")
    await page.getByTestId("retry-refresh").click()
    await expect(header(page)).toContainText("Reviewed, in force")
    await expect(failed).toHaveCount(0)
    await expect(markReviewed(page)).toHaveCount(0)
    await expect(success(page, "Signed off")).toBeVisible()
    expect(api.posts()).toHaveLength(1)

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })

  test("a 2xx that is not JSON is not reported as success, and the page does not throw", async ({ page }) => {
    const errors = watchErrors(page)
    const api = await mockBackend(page)
    await openDetail(page, "jrule_health_v1")
    await page.locator(`#confirm-${FS_ID}`).fill("CPD Form #2210")
    await page.route(
      (url) => /\/review$/.test(url.pathname),
      (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html>ok</html>" })
    )
    await markReviewed(page).click()

    const notice = page.locator('[role="alert"][data-outcome="unknown"]')
    await expect(notice).toContainText("Outcome unknown: the server's answer could not be read")
    await expect(success(page)).toHaveCount(0)

    expect(errors).toEqual([])
    expect(api.unexpected).toEqual([])
  })
})
