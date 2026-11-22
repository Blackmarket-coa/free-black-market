import { readFileSync } from "fs"
import path from "path"
import type { ReactElement } from "react"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { Route, Routes } from "react-router-dom"
import { StaticRouter } from "react-router-dom/server"
import { describe, expect, it, vi } from "vitest"

import type { AdminJurisdictionRule } from "@custom-types/jurisdiction-rule"
import {
  jurisdictionCoverageQueryKeys,
  jurisdictionRuleQueryKeys,
  jurisdictionSourceQueryKeys,
} from "@hooks/api/jurisdiction-rules"
import {
  CorrectionPanel,
  ReviewForm,
  ReviewPanel,
  RuleDetail,
  WithdrawForm,
  WithdrawPanel,
} from "@routes/jurisdiction-rules/rule-detail/rule-detail"
import { RuleList } from "@routes/jurisdiction-rules/rule-list/rule-list"
import { ActionNotice, useSingleFlight } from "@routes/jurisdiction-rules/rule-parts"
import { citedDocuments, refusalOutcome, reviewSubmission, withdrawSubmission } from "@routes/jurisdiction-rules/rule-review"
import {
  ALL_RULES,
  FACT_SHEET_ID,
  FACT_SHEET_SHA,
  FAQ_ID,
  FAQ_SHA,
  NC_COVERAGE,
  SC_COVERAGE,
  annualCapDraft,
  healthWithdrawn,
  historyOf,
  permitDraft,
  statementV1,
  statementV2,
  statementV3,
} from "@routes/jurisdiction-rules/__fixtures__/rules"

/**
 * The screens as they render, server-side (`react-dom/server`): this panel's
 * test runner has no DOM, so nothing here clicks or types. What a click does
 * is pinned in `rule-review.spec.ts` and `hooks/api/jurisdiction-rules.spec.ts`;
 * this pins what each state shows and which controls are enabled.
 */

vi.mock("@lib/client", () => ({
  backendUrl: "https://api.example.test",
  sdk: { client: { getToken: vi.fn(), fetch: vi.fn(() => new Promise(() => {})) } },
}))

const seeded = () => {
  const client = new QueryClient()
  client.setQueryData(jurisdictionRuleQueryKeys.list(undefined), { rules: ALL_RULES, count: ALL_RULES.length })
  client.setQueryData(jurisdictionCoverageQueryKeys.list({ program: "home_based_food" }), {
    program: "home_based_food",
    jurisdictions: [SC_COVERAGE, NC_COVERAGE],
    count: 2,
  })
  for (const rule of ALL_RULES) {
    client.setQueryData(jurisdictionRuleQueryKeys.detail(rule.id), { rule, history: historyOf(rule), sources: [] })
  }
  client.setQueryData(jurisdictionSourceQueryKeys.list({ jurisdiction_code: "US-SC" }), { sources: [], count: 0 })

  return client
}

const render = (location: string, element?: ReactElement) =>
  renderToStaticMarkup(
    <QueryClientProvider client={seeded()}>
      <StaticRouter location={location}>
        {element ?? (
          <Routes>
            <Route path="/jurisdiction-rules" element={<RuleList />} />
            <Route path="/jurisdiction-rules/:id" element={<RuleDetail />} />
          </Routes>
        )}
      </StaticRouter>
    </QueryClientProvider>
  )

const detail = (rule: AdminJurisdictionRule) => render(`/jurisdiction-rules/${rule.id}`)

/** The opening tag of the element carrying this `data-testid`. */
const tagOf = (html: string, testId: string) => {
  const match = html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))
  if (!match) throw new Error(`No element with data-testid="${testId}"`)

  return match[0]
}
const isDisabled = (html: string, testId: string) => /\sdisabled=""/.test(tagOf(html, testId))

/** The markup inside the element carrying this `data-testid` (it must not nest its own tag name). */
const innerOf = (html: string, testId: string) => {
  const open = tagOf(html, testId)
  const name = open.match(/^<([a-z]+)/)![1]
  const start = html.indexOf(open) + open.length

  return html.slice(start, html.indexOf(`</${name}>`, start))
}

/** Text with the markup taken out and entities decoded, for reading sentences across tags. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")

describe("the list", () => {
  it("groups by state and program and shows coverage", () => {
    const text = textOf(render("/jurisdiction-rules"))
    expect(text).toContain("South Carolina (US-SC) · Home-based food")
    expect(text).toContain("3 of 4 required rules have no reviewed version in force.")
    expect(text).toContain("Not yet reviewed: permit.retail_food_permit, claims.health, sales.annual_cap")
    expect(text).toContain("The other 1 jurisdictions (states and DC) have no rules on file and read not covered.")
    expect(text).not.toContain("North Carolina")
  })

  it("shows the versions in force by default, each with status, source document and date, and reviewer", () => {
    const html = render("/jurisdiction-rules")
    const standings = [...html.matchAll(/data-standing="(\w+)"/g)].map((m) => m[1])
    expect(standings).toEqual(["pending_draft", "pending_draft", "reviewed_in_force", "withdrawn", "pending_draft"])
    expect(html).not.toContain(`/jurisdiction-rules/${statementV1.id}"`)

    const text = textOf(html)
    for (const label of ["Draft, awaiting review", "Reviewed, in force", "Withdrawn", "Correction pending"]) {
      expect(text).toContain(label)
    }
    expect(text).not.toContain("Superseded")
    expect(text).toContain("CPD Form #2210 · 2026-05-01")
    expect(text).toContain("Are you interested in selling food out of your home? · not stated")
    expect(text).toContain("Pat Owner <owner@example.test>")
    expect(text).toContain("Not reviewed")
  })

  it("reaches history: every version, superseded ones included", () => {
    const html = render("/jurisdiction-rules?history=1")
    expect(html).toContain(`/jurisdiction-rules/${statementV1.id}"`)
    expect([...html.matchAll(/data-standing="(\w+)"/g)]).toHaveLength(ALL_RULES.length)
    expect(textOf(html)).toContain("Superseded")
    expect(textOf(html)).toContain("Show current versions only")
  })
})

describe("the detail, by standing", () => {
  it("a draft: the text, its sources as stored, and all three actions", () => {
    const html = detail(permitDraft)
    const text = textOf(html)
    expect(text).toContain("permit.retail_food_permit · version 1")
    expect(text).toContain("Draft, awaiting review")
    expect(text).toContain(permitDraft.display_text)
    expect(text).toContain("Effective date: not stated")
    expect(text).toContain("Neither source states when this took effect.")
    expect(text).toContain('"retail_food_permit_required": false')
    expect(innerOf(html, "content-hash")).toBe(permitDraft.content_sha256)
    expect(textOf(innerOf(html, "effective-date"))).toBe("Effective date: not stated")

    // Every citation: quote, locator, and the document details signed with it.
    for (const citation of permitDraft.citations) {
      expect(text).toContain(citation.quote!)
      expect(text).toContain(citation.locator)
    }
    for (const value of [
      "Home-Based Food Production (Cottage Law)",
      "Are you interested in selling food out of your home?",
      "South Carolina Department of Agriculture",
      "https://agriculture.sc.gov/retail-food-safety",
      "https://agriculture.sc.gov/wp-content/uploads/2025/07/RF_SellingFoodFromHomeFAQ2025.pdf",
      "CPD Form #2210",
      "2026-05-01",
      "Printed in the footer as 5/1/26.",
      "No date or form number is printed on the document.",
      FACT_SHEET_SHA,
      FAQ_SHA,
      "docs/sources/us-sc/scda-cpd-2210-home-based-food-production-2026-05-01.pdf",
    ]) {
      expect(text).toContain(value)
    }
    expect(text).toMatch(/Document idnot stated/)
    expect(text).toMatch(/Document datenot stated/)

    expect(text).toContain("by the seed script")
    expect(text).toMatch(/ReviewedNot reviewed/)
    expect(html).toContain('id="confirm-jsrc_fact_sheet"')
    expect(html).toContain('id="confirm-jsrc_faq"')
    expect(isDisabled(html, "mark-reviewed")).toBe(true)
    expect(text).toContain("Propose correction")
    expect(text).toContain("Withdraw")
    expect(text).toContain("This is the first version on file")
  })

  it("the reviewed version in force: who signed it and when, a diff against the version before, no sign-off", () => {
    const html = detail(statementV2)
    const text = textOf(html)
    expect(text).toContain("Reviewed, in force")
    expect(text).toContain("Pat Owner <owner@example.test>")
    expect(text).toContain("Note: Checked against the fact sheet.")
    expect(html).not.toContain('data-testid="mark-reviewed"')
    expect(text).toContain("Propose correction")
    expect(text).toContain("Withdraw")

    expect(text).toContain("Changes from version 1")
    // v1 "…carry this statement: PROCESSED…", v2 "…carry this statement, printed in all capital letters … background: PROCESSED…".
    const diff = innerOf(html, "diff")
    expect([...diff.matchAll(/<del[^>]*>([^<]*)<\/del>/g)].map((m) => m[1])).toEqual(["statement:"])
    expect([...diff.matchAll(/<ins[^>]*>([^<]*)<\/ins>/g)].map((m) => m[1])).toEqual([
      "statement,",
      "printed in all capital letters and in a color that clearly contrasts with the background: ",
    ])
    expect(textOf(html)).toContain("Nothing else changed")
  })

  it("a superseded version: history only, with the version that replaced it", () => {
    const html = detail(statementV1)
    const text = textOf(html)
    expect(text).toContain("Superseded")
    expect(text).toContain("A later version replaced this one.")
    expect(html).toContain(`href="/jurisdiction-rules/${statementV2.id}"`)
    expect(text).toContain("by version 2")
    expect(html).not.toContain('data-testid="mark-reviewed"')
    expect(text).not.toContain("Propose correction")
    expect(text).not.toMatch(/>Withdraw</)
    // Signed once, and the record says so.
    expect(text).toContain("Pat Owner <owner@example.test>")
  })

  it("a withdrawn version: who withdrew it and why, and no actions", () => {
    const html = detail(healthWithdrawn)
    const text = textOf(html)
    expect(text).toContain("Withdrawn")
    expect(text).toContain("Reason: Wording to be checked against the fact sheet again.")
    expect(text).toContain("user_editor")
    expect(text).toContain("This version was withdrawn.")
    expect(html).not.toContain('data-testid="mark-reviewed"')
    expect(text).not.toContain("Propose correction")
  })

  it("a not-stated rule shows its citations without a quote", () => {
    const html = detail(annualCapDraft)
    expect(html).not.toContain('data-testid="quote"')
    expect(textOf(html)).toContain("No quote: this citation names a document that was read in full")
    expect(textOf(html)).toContain("Not stated in the sources")
  })

  it("a draft correcting a reviewed version can be signed off, and compares with that version", () => {
    const html = detail(statementV3)
    expect(isDisabled(html, "mark-reviewed")).toBe(true)
    expect(textOf(html)).toContain("Changes from version 2")
    expect(html).toMatch(/<del[^>]*>[^<]*printed/)
  })
})

describe("Mark reviewed", () => {
  const props = (rule: AdminJurisdictionRule, typed: Record<string, string>, pending = false) => {
    const submission = reviewSubmission(rule, typed, "")

    return {
      rule,
      documents: citedDocuments(rule),
      typed,
      onTyped: () => {},
      note: "",
      onNote: () => {},
      problems: submission.problems,
      canSubmit: submission.body !== null,
      pending,
      onSubmit: () => {},
    }
  }
  const named = { [FACT_SHEET_ID]: "CPD Form #2210", [FAQ_ID]: "Are you interested in selling food out of your home?" }

  it("the real panel opens with the button disabled: nothing is typed yet", () => {
    const html = render("/", <ReviewPanel rule={permitDraft} onOutcome={() => {}} />)
    expect(isDisabled(html, "mark-reviewed")).toBe(true)
    expect(textOf(html)).toContain('Type "CPD Form #2210" to confirm you checked the rule against it')
  })

  it("is enabled only once every document is named, and disabled again while the request is pending", () => {
    expect(isDisabled(renderToStaticMarkup(<ReviewForm {...props(permitDraft, {})} />), "mark-reviewed")).toBe(true)
    expect(
      isDisabled(renderToStaticMarkup(<ReviewForm {...props(permitDraft, { [FACT_SHEET_ID]: "CPD Form #2210" })} />), "mark-reviewed")
    ).toBe(true)
    expect(isDisabled(renderToStaticMarkup(<ReviewForm {...props(permitDraft, named)} />), "mark-reviewed")).toBe(false)
    expect(isDisabled(renderToStaticMarkup(<ReviewForm {...props(permitDraft, named, true)} />), "mark-reviewed")).toBe(true)
  })

  it("names each document to type, and the hash being signed", () => {
    const text = textOf(renderToStaticMarkup(<ReviewForm {...props(permitDraft, {})} />))
    expect(text).toContain("Type CPD Form #2210")
    expect(text).toContain("Type Are you interested in selling food out of your home?")
    expect(text).toContain(permitDraft.content_sha256.slice(0, 12))
  })
})

describe("what a refusal shows", () => {
  it("409 stale_review: the backend's message and what to do, and no success", () => {
    const message = "Not marked reviewed: this version was replaced by a later one. Reload the rule."
    const html = renderToStaticMarkup(
      <ActionNotice outcome={refusalOutcome("review", { status: 409, type: "stale_review", message })} />
    )
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('role="status"')
    const text = textOf(html)
    expect(textOf(innerOf(html, "refusal-message"))).toBe(message)
    expect(text).toContain("Not signed off: the rule changed after this page loaded it")
    expect(text).toContain("Nothing was signed.")
    expect(text).toContain("read it again, against its sources, before signing anything off")
    expect(text).toContain("HTTP 409 · stale_review")
  })

  it("403: the not-a-reviewer message", () => {
    const message =
      "Your admin login is not on the reviewer list (JURISDICTION_RULE_REVIEWER_USER_IDS, matched by admin user id)."
    const text = textOf(
      renderToStaticMarkup(<ActionNotice outcome={refusalOutcome("review", { status: 403, type: "not_a_reviewer", message })} />)
    )
    expect(text).toContain(`Not signed off: your login is not accepted as a reviewer${message}`)
  })

  it("400: every reason the backend listed", () => {
    const text = textOf(
      renderToStaticMarkup(
        <ActionNotice
          outcome={refusalOutcome("propose", {
            status: 400,
            message: "This is not a usable rule draft.",
            errors: ["citations[0].quote is required: the source's own words, verbatim"],
          })}
        />
      )
    )
    expect(text).toContain("Draft not saved: the server refused the request")
    expect(text).toContain("This is not a usable rule draft.")
    expect(text).toContain("citations[0].quote is required: the source's own words, verbatim")
  })
})

describe("Withdraw", () => {
  it("the real panel opens with the button disabled, asking for a reason", () => {
    const html = render("/", <WithdrawPanel rule={statementV2} onOutcome={() => {}} onClose={() => {}} />)
    expect(isDisabled(html, "withdraw")).toBe(true)
    expect(textOf(html)).toContain("Say why this version is being withdrawn")
    expect(textOf(html)).toContain("coverage stops reading covered")
  })

  it("is enabled once a reason is written", () => {
    const form = (reason: string) => {
      const submission = withdrawSubmission(statementV2, reason)

      return renderToStaticMarkup(
        <WithdrawForm
          rule={statementV2}
          reason={reason}
          onReason={() => {}}
          problems={submission.problems}
          canSubmit={submission.body !== null}
          pending={false}
          onSubmit={() => {}}
          onCancel={() => {}}
        />
      )
    }
    expect(isDisabled(form("  "), "withdraw")).toBe(true)
    expect(isDisabled(form("The fact sheet was reissued."), "withdraw")).toBe(false)
  })
})

describe("Propose correction", () => {
  it("opens filled in from the version, as the next version, saying what it replaces", () => {
    const html = render(
      "/",
      <CorrectionPanel rule={statementV2} history={historyOf(statementV2)} sources={[]} onOutcome={() => {}} onClose={() => {}} />
    )
    const text = textOf(html)
    expect(text).toContain("Saved as version 4 of label.statement, a draft.")
    expect(text).toContain("It replaces version 3, the draft now waiting for review.")
    expect(text).toContain("The reviewed version stays in force until the correction is itself reviewed.")
    expect(text).toContain(statementV2.display_text)
    expect(text).toContain(statementV2.citations[0].quote!)
    expect(isDisabled(html, "propose")).toBe(false)
  })

  it("a not-stated rule asks for no quote", () => {
    const html = render(
      "/",
      <CorrectionPanel rule={annualCapDraft} history={historyOf(annualCapDraft)} sources={[]} onOutcome={() => {}} onClose={() => {}} />
    )
    expect(html).not.toContain('id="citation-0-quote"')
    expect(textOf(html)).toContain("so it carries no quote")
  })
})

/**
 * What a click on each action panel runs, read as text: this runner has no
 * DOM to click in, so the rendered panels above show only their first state.
 * Each panel's button must run one single-flight handler that sends the
 * submission the screen checked (the loaded hash, a typed confirmation, a
 * reason, citations) through its mutation, and toasts success only on success.
 */
describe("the action panels' click handlers", () => {
  const source = readFileSync(path.join(__dirname, "rule-detail/rule-detail.tsx"), "utf8")
  const panel = (name: string) => {
    const start = source.indexOf(`export const ${name} = (`)
    expect(start).toBeGreaterThan(-1)

    return source.slice(start, source.indexOf("\n// ====", start))
  }
  const panels: Array<[string, string, string, string, string]> = [
    ["ReviewPanel", "review", "review", "reviewSubmission(rule, typed, note)", "onSubmit={submit}"],
    ["WithdrawPanel", "withdraw", "withdraw", "withdrawSubmission(rule, reason)", "onSubmit={submit}"],
    ["CorrectionPanel", "propose", "propose", "correctionSubmission(rule, form)", "onClick={submit}"],
  ]

  it.each(panels)("%s: one single-flight handler sends the checked submission", (name, action, mutation, built, bound) => {
    const block = panel(name)
    expect(block).toContain(`const submission = ${built}`)
    expect(block).toContain("const submit = useSingleFlight(async () => {")
    expect(block).toContain(`submitRuleAction("${action}", submission, ${mutation}.mutateAsync,`)
    expect(block.match(/mutateAsync|\.mutate\(/g)).toHaveLength(1)
    expect(block).toContain(bound)
  })

  it.each(panels)("%s: success is announced only when the outcome is a success", (name) => {
    const block = panel(name)
    const handler = block.slice(block.indexOf("const submit = useSingleFlight"))
    const toastAt = handler.indexOf("toast.success(")
    expect(toastAt).toBeGreaterThan(-1)
    expect(handler.slice(0, toastAt)).toMatch(/if \(outcome\.ok\b/)
  })
})

describe("useSingleFlight", () => {
  it("gives a component one guarded handler: a second call while the first runs does nothing", async () => {
    let handler: (() => Promise<void>) | null = null
    let release: () => void = () => {}
    const action = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    const Probe = () => {
      handler = useSingleFlight(action)

      return null
    }
    renderToStaticMarkup(<Probe />)
    const run = handler as unknown as () => Promise<void>
    const first = run()
    const second = run()
    expect(action).toHaveBeenCalledTimes(1)
    release()
    await Promise.all([first, second])
  })
})

it("statementV3 is the pending correction to statementV2 in these fixtures", () => {
  expect(historyOf(statementV2).map((v) => v.standing)).toEqual(["pending_draft", "reviewed_in_force", "superseded"])
  expect(statementV3.standing).toBe("pending_draft")
})
