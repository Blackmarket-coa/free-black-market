import type { ReactNode } from "react"
import { useState } from "react"

import { ArrowLeft } from "@medusajs/icons"
import { Button, Container, Heading, Input, Label, Select, Text, Textarea, toast } from "@medusajs/ui"
import { Link, useNavigate, useParams } from "react-router-dom"

import type {
  AdminJurisdictionRule,
  AdminJurisdictionSource,
  RuleCitation,
  RuleKind,
} from "@custom-types/jurisdiction-rule"
import {
  useJurisdictionCoverage,
  useJurisdictionRule,
  useJurisdictionSources,
  useProposeJurisdictionRule,
  useReviewJurisdictionRule,
  useWithdrawJurisdictionRule,
} from "@hooks/api/jurisdiction-rules"
import {
  ActionNotice,
  CoverageBadge,
  Field,
  Problems,
  StandingBadge,
  linkClass,
  useScrollIntoView,
  useSingleFlight,
} from "@routes/jurisdiction-rules/rule-parts"
import {
  COVERAGE_LABELS,
  KIND_LABELS,
  NOT_STATED,
  REVIEW_NOTE_MAX,
  RULE_KINDS,
  WITHDRAW_REASON_MAX,
  citedDocuments,
  correctionFormFrom,
  correctionSubmission,
  diffWords,
  documentDateText,
  effectiveDateText,
  formatTimestamp,
  inForce,
  otherChanges,
  previousVersion,
  programLabel,
  reviewSubmission,
  reviewerText,
  submitRuleAction,
  withdrawSubmission,
} from "@routes/jurisdiction-rules/rule-review"
import type { CitedDocument, CorrectionForm, RuleActionOutcome } from "@routes/jurisdiction-rules/rule-review"

/**
 * One rule version, read against its sources (`GET /admin/jurisdiction-rules/:id`).
 *
 * Shows everything the version's content hash covers: the display text, the
 * structured value, the effective date ("not stated" when the sources give
 * none), and every citation with its quote and the document details signed
 * with it. Then the version's record, its history and a diff against the
 * version before it.
 *
 * Actions, by where the version stands:
 *
 * - a draft awaiting review: Mark reviewed, Propose correction, Withdraw;
 * - the reviewed version in force: Propose correction, Withdraw;
 * - superseded or withdrawn: none. They are history.
 *
 * Mark reviewed sends the content hash of the version this page loaded,
 * after a typed confirmation naming each cited document. A refusal (403 not a
 * reviewer, 409 stale or hash mismatch, 400) is shown in the backend's words.
 */

const ruleLink = (id: string) => `/jurisdiction-rules/${id}`

// ==================== Reading ====================

const SignedText = ({ rule }: { rule: AdminJurisdictionRule }) => (
  <Container className="px-6 py-4">
    <Heading level="h2">The rule</Heading>
    <Text className="mt-2 whitespace-pre-wrap" data-testid="display-text">
      {rule.display_text}
    </Text>
    <div className="mt-3">
      <Field label="Kind">{KIND_LABELS[rule.kind] ?? rule.kind}</Field>
      <Field label="Effective">
        <span data-testid="effective-date">{effectiveDateText(rule)}</span>
        {rule.effective_note && <div className="text-ui-fg-subtle">{rule.effective_note}</div>}
      </Field>
      <Field label="Structured value">
        {rule.value === null || rule.value === undefined ? (
          <span className="text-ui-fg-subtle">None</span>
        ) : (
          <pre className="bg-ui-bg-subtle overflow-x-auto rounded-md p-2 font-mono text-xs">
            {JSON.stringify(rule.value, null, 2)}
          </pre>
        )}
      </Field>
      <Field label="Content hash">
        <span className="font-mono text-xs break-all" data-testid="content-hash">
          {rule.content_sha256}
        </span>
        <div className="text-ui-fg-subtle txt-small">
          The SHA-256 of everything on this page down to the citations. A sign-off sends it back, so it can only
          approve this exact text.
        </div>
      </Field>
    </div>
  </Container>
)

const SourceDetails = ({ citation }: { citation: RuleCitation }) => {
  const s = citation.source
  if (!s) {
    return (
      <Text size="small" className="text-ui-fg-error">
        The stored citation carries no document details (source {citation.source_id}).
      </Text>
    )
  }

  return (
    <div>
      <Field label="Source">{s.title}</Field>
      <Field label="Source record">
        <span className="font-mono text-xs break-all">{citation.source_id}</span>
      </Field>
      <Field label="Issuer">{s.issuer}</Field>
      <Field label="Address">
        {s.url ? (
          <a href={s.url} target="_blank" rel="noopener noreferrer" className={`${linkClass} break-all`}>
            {s.url}
          </a>
        ) : (
          NOT_STATED
        )}
      </Field>
      <Field label="Document id">{s.document_id ?? NOT_STATED}</Field>
      <Field label="Document date">
        {documentDateText(s.document_date)}
        {s.document_date_note && <div className="text-ui-fg-subtle">{s.document_date_note}</div>}
      </Field>
      <Field label="File SHA-256">
        <span className="font-mono text-xs break-all">{citation.source_sha256}</span>
      </Field>
      <Field label="Archived copy">
        <span className="font-mono text-xs break-all">{s.archive_ref}</span>
        <span className="text-ui-fg-subtle"> · retrieved {s.retrieved_at}</span>
      </Field>
      {s.notes && <Field label="Notes on the source">{s.notes}</Field>}
    </div>
  )
}

const Citations = ({ rule }: { rule: AdminJurisdictionRule }) => (
  <Container className="px-6 py-4">
    <Heading level="h2">Sources</Heading>
    <Text size="small" className="text-ui-fg-subtle">
      Each citation as stored with this version: the source&apos;s own words, where to find them, and the document
      details signed with it.
    </Text>
    <ol className="mt-3 flex flex-col gap-4">
      {rule.citations.map((citation, index) => (
        <li key={`${index}-${citation.source_id}`} className="border-ui-border-base border-l-2 pl-3">
          <Text size="small" weight="plus">
            Citation {index + 1} · {citation.locator}
          </Text>
          {citation.quote ? (
            <blockquote className="bg-ui-bg-subtle txt-small my-2 whitespace-pre-wrap rounded-md p-2" data-testid="quote">
              {citation.quote}
            </blockquote>
          ) : (
            <Text size="small" className="text-ui-fg-subtle my-2">
              No quote: this citation names a document that was read in full and says nothing on the topic.
            </Text>
          )}
          <SourceDetails citation={citation} />
        </li>
      ))}
    </ol>
  </Container>
)

const VersionRecord = ({ rule, history }: { rule: AdminJurisdictionRule; history: AdminJurisdictionRule[] }) => {
  const reviewer = reviewerText(rule)
  const replacement = rule.superseded_by_rule_id ? history.find((v) => v.id === rule.superseded_by_rule_id) : null

  return (
    <Container className="px-6 py-4">
      <Heading level="h2">Record</Heading>
      <div className="mt-2">
        <Field label="Proposed">
          {formatTimestamp(rule.created_at)}
          {" · "}
          {rule.proposed_by_user_id ? (
            <span className="font-mono text-xs">{rule.proposed_by_user_id}</span>
          ) : (
            "by the seed script"
          )}
        </Field>
        <Field label="Reviewed">
          {reviewer ? (
            <>
              {reviewer} · {formatTimestamp(rule.reviewed_at)}
              {rule.reviewed_by_user_id && <div className="font-mono text-xs">{rule.reviewed_by_user_id}</div>}
              {rule.review_note && <div className="whitespace-pre-wrap">Note: {rule.review_note}</div>}
            </>
          ) : (
            "Not reviewed"
          )}
        </Field>
        {rule.superseded_at && (
          <Field label="Superseded">
            {formatTimestamp(rule.superseded_at)}
            {rule.superseded_by_rule_id && (
              <>
                {" · by "}
                <Link to={ruleLink(rule.superseded_by_rule_id)} className={linkClass}>
                  {replacement ? `version ${replacement.version}` : rule.superseded_by_rule_id}
                </Link>
              </>
            )}
          </Field>
        )}
        {rule.withdrawn_at && (
          <Field label="Withdrawn">
            {formatTimestamp(rule.withdrawn_at)}
            {rule.withdrawn_by_user_id && <> · by <span className="font-mono text-xs">{rule.withdrawn_by_user_id}</span></>}
            {rule.withdrawn_reason && <div className="whitespace-pre-wrap">Reason: {rule.withdrawn_reason}</div>}
          </Field>
        )}
      </div>
    </Container>
  )
}

const HistoryAndDiff = ({ rule, history }: { rule: AdminJurisdictionRule; history: AdminJurisdictionRule[] }) => {
  const previous = previousVersion(rule, history)
  const others = previous ? otherChanges(previous, rule) : []
  const versions = [...history].sort((a, b) => b.version - a.version)

  return (
    <Container className="px-6 py-4">
      <Heading level="h2">Version history</Heading>
      <ol className="mt-2 flex flex-col gap-1">
        {versions.map((v) => (
          <li key={v.id} className="txt-small flex flex-wrap items-center gap-2">
            {v.id === rule.id ? (
              <span className="font-medium">Version {v.version} (this page)</span>
            ) : (
              <Link to={ruleLink(v.id)} className={linkClass}>
                Version {v.version}
              </Link>
            )}
            <StandingBadge standing={v.standing} />
            <span className="text-ui-fg-subtle">
              proposed {formatTimestamp(v.created_at)}
              {reviewerText(v) && <> · reviewed by {reviewerText(v)} {formatTimestamp(v.reviewed_at)}</>}
            </span>
          </li>
        ))}
      </ol>

      <Heading level="h3" className="mt-4">
        {previous ? `Changes from version ${previous.version}` : "Changes"}
      </Heading>
      {previous ? (
        <>
          <p className="txt-small mt-1 whitespace-pre-wrap" data-testid="diff">
            {diffWords(previous.display_text, rule.display_text).map((part, i) =>
              part.kind === "same" ? (
                <span key={i}>{part.text}</span>
              ) : part.kind === "added" ? (
                <ins key={i} className="bg-ui-tag-green-bg text-ui-tag-green-text no-underline">
                  {part.text}
                </ins>
              ) : (
                <del key={i} className="bg-ui-tag-red-bg text-ui-tag-red-text">
                  {part.text}
                </del>
              )
            )}
          </p>
          <Text size="xsmall" className="text-ui-fg-subtle mt-1" data-testid="other-changes">
            {others.length > 0
              ? `Also changed: ${others.join(", ")}. Compare this page with version ${previous.version}.`
              : "Nothing else changed: the kind, structured value, citations and effective date are as they were."}
          </Text>
        </>
      ) : (
        <Text size="small" className="text-ui-fg-subtle mt-1">
          This is the first version on file; there is nothing to compare it with.
        </Text>
      )}
    </Container>
  )
}

// ==================== Mark reviewed ====================

export type ReviewFormProps = {
  rule: AdminJurisdictionRule
  documents: CitedDocument[]
  typed: Record<string, string>
  onTyped: (sourceId: string, value: string) => void
  note: string
  onNote: (value: string) => void
  problems: string[]
  canSubmit: boolean
  pending: boolean
  /** The rule is being fetched again: what is on screen may be about to change. */
  refreshing: boolean
  /** The last refresh failed: what is on screen may be out of date. */
  refreshFailed?: boolean
  /** Shown at the top of the panel, above the confirmation (the text-changed warning). */
  notice?: ReactNode
  onSubmit: () => void
}

export const ReviewForm = ({
  rule,
  documents,
  typed,
  onTyped,
  note,
  onNote,
  problems,
  canSubmit,
  pending,
  refreshing,
  refreshFailed = false,
  notice,
  onSubmit,
}: ReviewFormProps) => (
  <Container className="px-6 py-4" data-testid="sign-off">
    <Heading level="h2">Mark reviewed</Heading>
    <Text size="small" className="text-ui-fg-subtle mt-1">
      You are signing off version {rule.version} of <span className="font-mono">{rule.rule_key}</span>: the text, the
      structured value and the {rule.citations.length === 1 ? "citation" : `${rule.citations.length} citations`} shown
      on this page (content hash <span className="font-mono">{rule.content_sha256.slice(0, 12)}…</span>). If that text
      changes while the page is open, what you typed here is cleared and you are asked to read it again; if the rule
      has moved on at the server, the server refuses and nothing is recorded. The sign-off is recorded under your own
      admin login; only logins on the operator&apos;s reviewer list can sign off.
    </Text>
    <div className="mt-3 flex flex-col gap-3">
      {notice}
      <Text size="small" weight="plus">
        To confirm, type the name of each document you checked this rule against.
      </Text>
      {documents.map((d) => (
        <div key={d.source_id}>
          <Label htmlFor={`confirm-${d.source_id}`} size="small">
            Type <span className="font-mono">{d.name}</span>
            <span className="text-ui-fg-subtle">
              {" "}
              ({[d.title !== d.name ? d.title : null, d.issuer, `date: ${documentDateText(d.document_date)}`]
                .filter(Boolean)
                .join(" · ")}
              )
            </span>
          </Label>
          <Input
            id={`confirm-${d.source_id}`}
            size="small"
            autoComplete="off"
            value={typed[d.source_id] ?? ""}
            onChange={(e) => onTyped(d.source_id, e.target.value)}
          />
        </div>
      ))}
      <div>
        <Label htmlFor="review-note" size="small">
          Note (optional, recorded with the sign-off)
        </Label>
        <Textarea
          id="review-note"
          rows={2}
          maxLength={REVIEW_NOTE_MAX}
          value={note}
          onChange={(e) => onNote(e.target.value)}
        />
      </div>
      <Problems problems={problems} />
      {refreshFailed ? (
        <Text size="small" className="text-ui-fg-subtle">
          This page could not refresh the rule, so it cannot be signed off until a refresh succeeds.
        </Text>
      ) : (
        refreshing &&
        !pending && (
          <Text size="small" className="text-ui-fg-subtle">
            Checking the rule with the server before it can be signed off…
          </Text>
        )
      )}
      <div>
        <Button
          size="small"
          data-testid="mark-reviewed"
          disabled={!canSubmit || pending || refreshing || refreshFailed}
          isLoading={pending}
          onClick={onSubmit}
        >
          Mark reviewed
        </Button>
      </div>
    </div>
  </Container>
)

/**
 * The sign-off. Mounted by the page keyed by version id and content hash
 * (`RulePage`), so what is typed here belongs to exactly one text: another
 * version, or the same version coming back with different text, starts from
 * an empty confirmation.
 */
export const ReviewPanel = ({
  rule,
  onOutcome,
  refreshing = false,
  refreshFailed = false,
  notice,
}: {
  rule: AdminJurisdictionRule
  onOutcome: (o: RuleActionOutcome) => void
  refreshing?: boolean
  refreshFailed?: boolean
  notice?: ReactNode
}) => {
  const review = useReviewJurisdictionRule(rule.id)
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [note, setNote] = useState("")
  const documents = citedDocuments(rule)
  // Built from `rule`, the version on screen. The hash is that row's own, as
  // the server sent it with the text shown: never recomputed, and not fetched
  // again at click time.
  const submission = reviewSubmission(rule, typed, note)

  const submit = useSingleFlight(async () => {
    const outcome = await submitRuleAction("review", submission, review.mutateAsync, (result) => ({
      title: `Signed off: ${result.rule.rule_key}, version ${result.rule.version}`,
      detail:
        `Version ${result.rule.version} of ${result.rule.rule_key} is reviewed and in force.` +
        (result.superseded_rule_id ? " The version reviewed before it is superseded." : "") +
        ` Coverage for ${result.coverage.jurisdiction_code} reads ${COVERAGE_LABELS[result.coverage.status].toLowerCase()}.`,
    }))
    if (!outcome) return
    if (outcome.ok) toast.success(outcome.title)
    else toast.error(outcome.title)
    onOutcome(outcome)
  })

  return (
    <ReviewForm
      rule={rule}
      documents={documents}
      typed={typed}
      onTyped={(sourceId, value) => setTyped((t) => ({ ...t, [sourceId]: value }))}
      note={note}
      onNote={setNote}
      problems={submission.problems}
      canSubmit={submission.body !== null}
      pending={review.isPending}
      refreshing={refreshing}
      refreshFailed={refreshFailed}
      notice={notice}
      onSubmit={submit}
    />
  )
}

// ==================== Withdraw ====================

export type WithdrawFormProps = {
  rule: AdminJurisdictionRule
  reason: string
  onReason: (value: string) => void
  problems: string[]
  canSubmit: boolean
  pending: boolean
  /** The page could not refresh the rule: nothing is sent until it has. */
  unavailable?: boolean
  onSubmit: () => void
  onCancel: () => void
}

export const WithdrawForm = ({
  rule,
  reason,
  onReason,
  problems,
  canSubmit,
  pending,
  unavailable = false,
  onSubmit,
  onCancel,
}: WithdrawFormProps) => (
  <Container className="px-6 py-4">
    <Heading level="h2">Withdraw version {rule.version}</Heading>
    <Text size="small" className="text-ui-fg-subtle mt-1">
      {rule.standing === "reviewed_in_force"
        ? "This is the reviewed text in force. Withdrawn, the rule has no reviewed text and coverage stops reading covered. Putting text back takes a new version and a reviewer's sign-off."
        : "This draft stops waiting for review. The row stays on file, with who withdrew it, when and why."}
    </Text>
    <div className="mt-3 flex flex-col gap-3">
      <div>
        <Label htmlFor="withdraw-reason" size="small">
          Reason (required, recorded with the withdrawal)
        </Label>
        <Textarea
          id="withdraw-reason"
          rows={3}
          maxLength={WITHDRAW_REASON_MAX}
          value={reason}
          onChange={(e) => onReason(e.target.value)}
        />
      </div>
      <Problems problems={problems} />
      <div className="flex gap-2">
        <Button
          size="small"
          variant="danger"
          data-testid="withdraw"
          disabled={!canSubmit || pending || unavailable}
          isLoading={pending}
          onClick={onSubmit}
        >
          Withdraw version {rule.version}
        </Button>
        <Button size="small" variant="secondary" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      </div>
    </div>
  </Container>
)

export const WithdrawPanel = ({
  rule,
  onOutcome,
  onClose,
  unavailable = false,
}: {
  rule: AdminJurisdictionRule
  onOutcome: (o: RuleActionOutcome) => void
  onClose: () => void
  unavailable?: boolean
}) => {
  const withdraw = useWithdrawJurisdictionRule(rule.id)
  const [reason, setReason] = useState("")
  const submission = withdrawSubmission(rule, reason)

  const submit = useSingleFlight(async () => {
    const outcome = await submitRuleAction("withdraw", submission, withdraw.mutateAsync, (result) => ({
      title: `Withdrawn: ${result.rule.rule_key}, version ${result.rule.version}`,
      detail: `Version ${result.rule.version} of ${result.rule.rule_key} is withdrawn. Coverage for ${result.coverage.jurisdiction_code} reads ${COVERAGE_LABELS[result.coverage.status].toLowerCase()}.`,
    }))
    if (!outcome) return
    if (outcome.ok) {
      toast.success(outcome.title)
      onClose()
    } else {
      toast.error(outcome.title)
    }
    onOutcome(outcome)
  })

  return (
    <WithdrawForm
      rule={rule}
      reason={reason}
      onReason={setReason}
      problems={submission.problems}
      canSubmit={submission.body !== null}
      pending={withdraw.isPending}
      unavailable={unavailable}
      onSubmit={submit}
      onCancel={onClose}
    />
  )
}

// ==================== Propose correction ====================

const sourceName = (s: Pick<AdminJurisdictionSource, "document_id" | "title">) => s.document_id || s.title

export const CorrectionPanel = ({
  rule,
  history,
  sources,
  onOutcome,
  onClose,
  unavailable = false,
}: {
  rule: AdminJurisdictionRule
  history: AdminJurisdictionRule[]
  sources: AdminJurisdictionSource[]
  onOutcome: (o: RuleActionOutcome) => void
  onClose: () => void
  unavailable?: boolean
}) => {
  const navigate = useNavigate()
  const propose = useProposeJurisdictionRule()
  const onFile = useJurisdictionSources(rule.jurisdiction_code)
  const [form, setForm] = useState<CorrectionForm>(() => correctionFormFrom(rule))
  const submission = correctionSubmission(rule, form)
  const notStated = form.kind === "not_stated"
  const nextVersion = Math.max(...history.map((v) => v.version), rule.version) + 1
  const pendingDraft = history.find((v) => v.standing === "pending_draft")

  // The sources on file for the jurisdiction; until they load, the ones this version cites.
  const options = new Map<string, string>()
  for (const s of onFile.sources ?? sources) options.set(s.id, sourceName(s))
  for (const c of rule.citations) if (!options.has(c.source_id)) options.set(c.source_id, c.source ? sourceName(c.source) : c.source_id)
  const firstSource = rule.citations[0]?.source_id ?? ""

  const setCitation = (index: number, patch: Partial<CorrectionForm["citations"][number]>) =>
    setForm((f) => ({ ...f, citations: f.citations.map((c, i) => (i === index ? { ...c, ...patch } : c)) }))

  const submit = useSingleFlight(async () => {
    const outcome = await submitRuleAction("propose", submission, propose.mutateAsync, (result) => ({
      title: `Draft saved: ${result.rule.rule_key}, version ${result.rule.version}`,
      detail: result.superseded_draft_id ? "It replaces the draft that was waiting for review." : null,
      ruleId: result.rule.id,
    }))
    if (!outcome) return
    if (outcome.ok && outcome.ruleId) {
      toast.success(outcome.title)
      navigate(ruleLink(outcome.ruleId))

      return
    }
    if (!outcome.ok) toast.error(outcome.title)
    onOutcome(outcome)
  })

  return (
    <Container className="px-6 py-4">
      <Heading level="h2">Propose a correction</Heading>
      <Text size="small" className="text-ui-fg-subtle mt-1">
        Saved as version {nextVersion} of <span className="font-mono">{rule.rule_key}</span>, a draft.{" "}
        {pendingDraft && pendingDraft.id !== rule.id
          ? `It replaces version ${pendingDraft.version}, the draft now waiting for review. `
          : rule.standing === "pending_draft"
            ? "It replaces this draft as the one waiting for review. "
            : ""}
        {history.some((v) => v.standing === "reviewed_in_force")
          ? "The reviewed version stays in force until the correction is itself reviewed."
          : "Once Plates is on for sellers, they see a draft marked as a draft."}
      </Text>

      <div className="mt-3 flex flex-col gap-3">
        <div>
          <Label htmlFor="correction-kind" size="small">
            Kind
          </Label>
          <Select value={form.kind} onValueChange={(value) => setForm((f) => ({ ...f, kind: value as RuleKind }))}>
            <Select.Trigger id="correction-kind" aria-label="Kind">
              <Select.Value />
            </Select.Trigger>
            <Select.Content>
              {RULE_KINDS.map((k) => (
                <Select.Item key={k} value={k}>
                  {KIND_LABELS[k]}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
        </div>
        <div>
          <Label htmlFor="correction-text" size="small">
            Display text
          </Label>
          <Textarea
            id="correction-text"
            rows={5}
            value={form.display_text}
            onChange={(e) => setForm((f) => ({ ...f, display_text: e.target.value }))}
          />
        </div>
        <div>
          <Label htmlFor="correction-value" size="small">
            Structured value (JSON object; empty for none)
          </Label>
          <Textarea
            id="correction-value"
            rows={6}
            className="font-mono text-xs"
            value={form.value}
            onChange={(e) => setForm((f) => ({ ...f, value: e.target.value }))}
          />
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <Label htmlFor="correction-effective-from" size="small">
              Effective date (YYYY-MM-DD; empty when the sources state none)
            </Label>
            <Input
              id="correction-effective-from"
              size="small"
              placeholder="not stated"
              value={form.effective_from}
              onChange={(e) => setForm((f) => ({ ...f, effective_from: e.target.value }))}
            />
          </div>
          <div>
            <Label htmlFor="correction-effective-note" size="small">
              Effective note
            </Label>
            <Input
              id="correction-effective-note"
              size="small"
              value={form.effective_note}
              onChange={(e) => setForm((f) => ({ ...f, effective_note: e.target.value }))}
            />
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <Text size="small" weight="plus">
            Citations (at least one)
          </Text>
          {form.citations.map((citation, index) => (
            <div key={index} className="border-ui-border-base flex flex-col gap-2 border-l-2 pl-3">
              <div>
                <Label htmlFor={`citation-${index}-source`} size="small">
                  Citation {index + 1}: source document
                </Label>
                <Select value={citation.source_id} onValueChange={(value) => setCitation(index, { source_id: value })}>
                  <Select.Trigger id={`citation-${index}-source`} aria-label={`Citation ${index + 1} source`}>
                    <Select.Value />
                  </Select.Trigger>
                  <Select.Content>
                    {[...options.entries()].map(([id, name]) => (
                      <Select.Item key={id} value={id}>
                        {name}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select>
              </div>
              <div>
                <Label htmlFor={`citation-${index}-locator`} size="small">
                  Where in the document
                </Label>
                <Input
                  id={`citation-${index}-locator`}
                  size="small"
                  value={citation.locator}
                  onChange={(e) => setCitation(index, { locator: e.target.value })}
                />
              </div>
              {notStated ? (
                <Text size="xsmall" className="text-ui-fg-subtle">
                  A not-stated rule cites a document read in full that says nothing on the topic, so it carries no
                  quote.
                </Text>
              ) : (
                <div>
                  <Label htmlFor={`citation-${index}-quote`} size="small">
                    Quote (the source&apos;s own words, verbatim)
                  </Label>
                  <Textarea
                    id={`citation-${index}-quote`}
                    rows={3}
                    value={citation.quote}
                    onChange={(e) => setCitation(index, { quote: e.target.value })}
                  />
                </div>
              )}
              <div>
                <Button
                  size="small"
                  variant="transparent"
                  disabled={form.citations.length <= 1}
                  onClick={() => setForm((f) => ({ ...f, citations: f.citations.filter((_, i) => i !== index) }))}
                >
                  Remove citation {index + 1}
                </Button>
              </div>
            </div>
          ))}
          <div>
            <Button
              size="small"
              variant="secondary"
              onClick={() =>
                setForm((f) => ({ ...f, citations: [...f.citations, { source_id: firstSource, locator: "", quote: "" }] }))
              }
            >
              Add a citation
            </Button>
          </div>
        </div>

        <Problems problems={submission.problems} />
        <div className="flex gap-2">
          <Button
            size="small"
            data-testid="propose"
            disabled={submission.body === null || propose.isPending || unavailable}
            isLoading={propose.isPending}
            onClick={submit}
          >
            Save as draft version {nextVersion}
          </Button>
          <Button size="small" variant="secondary" onClick={onClose} disabled={propose.isPending}>
            Cancel
          </Button>
        </div>
      </div>
    </Container>
  )
}

// ==================== The page ====================

type OpenPanel = "correct" | "withdraw" | null

/**
 * Shown when the version on screen comes back from the server with a
 * different content hash than the one this page first showed. The backend
 * never rewrites a version's content, so this takes a row altered in the
 * database; the page does not let a confirmation typed against the old text
 * sign the new one (`ReviewPanel` is keyed by the hash and starts empty).
 */
export const TextChangedNotice = ({ from, to, onRead }: { from: string; to: string; onRead: () => void }) => {
  const ref = useScrollIntoView(to)

  return (
    <div ref={ref} role="alert" data-testid="text-changed" className="border-ui-tag-orange-border bg-ui-tag-orange-bg rounded-md border px-4 py-3">
      <Text size="small" weight="plus" className="text-ui-tag-orange-text">
        The text of this version changed while this page was open
      </Text>
      <Text size="small" className="text-ui-fg-base mt-1">
        The server now returns content hash <span className="font-mono">{to.slice(0, 12)}…</span> for it, not{" "}
        <span className="font-mono">{from.slice(0, 12)}…</span>. Anything typed in the sign-off was cleared. Read the
        rule again, against its sources, before signing it off.
      </Text>
      <button type="button" className={`${linkClass} txt-small mt-2`} onClick={onRead}>
        Dismiss
      </button>
    </div>
  )
}

/**
 * Shown when the rule on screen could not be fetched again. The page stays,
 * with any notice about the last action (which may be the only record of an
 * outcome the admin has to check), but it may be out of date, so nothing on
 * it can be acted on until a refresh succeeds.
 */
export const RefreshFailedNotice = ({
  error,
  retrying,
  onRetry,
}: {
  error: Error
  retrying: boolean
  onRetry: () => void
}) => {
  const ref = useScrollIntoView(error)

  return (
    <div ref={ref} role="alert" data-testid="refresh-failed" className="border-ui-tag-orange-border bg-ui-tag-orange-bg rounded-md border px-4 py-3">
      <Text size="small" weight="plus" className="text-ui-tag-orange-text">
        This page could not refresh the rule and may be out of date
      </Text>
      <Text size="small" className="text-ui-fg-base mt-1">
        {error.message ? `The server could not be reached or refused the request: ${error.message}. ` : ""}
        What is shown here is the rule as it was last loaded. Signing off, withdrawing and proposing a correction are
        unavailable until a refresh succeeds.
      </Text>
      <div className="mt-2">
        <Button size="small" variant="secondary" data-testid="retry-refresh" isLoading={retrying} disabled={retrying} onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  )
}

const RulePage = ({
  rule,
  history,
  sources,
  refreshing,
  refreshError,
  onRetry,
}: {
  rule: AdminJurisdictionRule
  history: AdminJurisdictionRule[]
  sources: AdminJurisdictionSource[]
  refreshing: boolean
  /** The last fetch of this rule failed; what is on screen is the rule as last loaded. */
  refreshError: Error | null
  onRetry: () => void
}) => {
  const [outcome, setOutcome] = useState<RuleActionOutcome | null>(null)
  // A form is opened on one text: if the version comes back with other text,
  // the form, and anything typed in it, is gone.
  const [open, setOpen] = useState<{ panel: OpenPanel; hash: string } | null>(null)
  const openPanel = open && open.hash === rule.content_sha256 ? open.panel : null
  const toggle = (panel: OpenPanel) =>
    setOpen(openPanel === panel ? null : { panel, hash: rule.content_sha256 })
  // The hash this page first showed for this version, until the admin says
  // they have read a changed text.
  const [shownHash, setShownHash] = useState(rule.content_sha256)
  const { jurisdictions } = useJurisdictionCoverage()
  const coverage =
    jurisdictions?.find((j) => j.jurisdiction_code === rule.jurisdiction_code && j.program === rule.program) ?? null
  const current = inForce(rule.standing)
  const refreshFailed = refreshError !== null
  const textChanged =
    rule.content_sha256 !== shownHash ? (
      <TextChangedNotice from={shownHash} to={rule.content_sha256} onRead={() => setShownHash(rule.content_sha256)} />
    ) : null

  return (
    <>
      <Container className="px-6 py-4">
        <div className="flex flex-wrap items-center gap-2">
          <Heading>
            <span className="font-mono">{rule.rule_key}</span> · version {rule.version}
          </Heading>
          <StandingBadge standing={rule.standing} />
        </div>
        <Text size="small" className="text-ui-fg-subtle">
          {coverage ? `${coverage.jurisdiction_name} (${rule.jurisdiction_code})` : rule.jurisdiction_code} ·{" "}
          {programLabel(rule.program)}
          {coverage && (
            <>
              {" · coverage "}
              <CoverageBadge status={coverage.status} />
            </>
          )}
        </Text>
        {!current && (
          <Text size="small" className="text-ui-fg-subtle mt-2">
            {rule.standing === "superseded"
              ? "A later version replaced this one. It is kept as history and cannot be signed off or withdrawn."
              : "This version was withdrawn. It is kept as history; a rule is put back by proposing a new version."}
          </Text>
        )}
      </Container>

      <SignedText rule={rule} />
      <Citations rule={rule} />
      <VersionRecord rule={rule} history={history} />

      {rule.standing === "pending_draft" ? (
        // Keyed by version and hash: a confirmation belongs to one text. The
        // text-changed warning sits inside, above the emptied confirmation.
        <ReviewPanel
          key={`review:${rule.id}:${rule.content_sha256}`}
          rule={rule}
          onOutcome={setOutcome}
          refreshing={refreshing}
          refreshFailed={refreshFailed}
          notice={textChanged}
        />
      ) : (
        textChanged
      )}

      {current && (
        <Container className="flex flex-wrap items-center gap-2 px-6 py-4">
          <Button
            size="small"
            variant={openPanel === "correct" ? "primary" : "secondary"}
            disabled={refreshFailed}
            onClick={() => toggle("correct")}
          >
            Propose correction
          </Button>
          <Button
            size="small"
            variant={openPanel === "withdraw" ? "primary" : "secondary"}
            disabled={refreshFailed}
            onClick={() => toggle("withdraw")}
          >
            Withdraw
          </Button>
        </Container>
      )}
      {/* Keyed by version and text too (each with its own prefix: the panels are siblings, and a key must
          be unique among them): a draft or a reason written for one text never stands on another. */}
      {current && openPanel === "correct" && (
        <CorrectionPanel
          key={`correct:${rule.id}:${rule.content_sha256}`}
          rule={rule}
          history={history}
          sources={sources}
          onOutcome={setOutcome}
          onClose={() => setOpen(null)}
          unavailable={refreshFailed}
        />
      )}
      {current && openPanel === "withdraw" && (
        <WithdrawPanel
          key={`withdraw:${rule.id}:${rule.content_sha256}`}
          rule={rule}
          onOutcome={setOutcome}
          onClose={() => setOpen(null)}
          unavailable={refreshFailed}
        />
      )}

      {/* Below the actions, where the click was, and scrolled into view. */}
      {refreshError && <RefreshFailedNotice error={refreshError} retrying={refreshing} onRetry={onRetry} />}
      {outcome && <ActionNotice outcome={outcome} onDismiss={() => setOutcome(null)} />}

      <HistoryAndDiff rule={rule} history={history} />
    </>
  )
}

export const RuleDetail = () => {
  const { id = "" } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { rule, history, sources, isLoading, isFetching, error, refetch } = useJurisdictionRule(id)

  const back = (
    <div>
      <Button variant="transparent" size="small" onClick={() => navigate("/jurisdiction-rules")}>
        <ArrowLeft />
        Back to jurisdiction rules
      </Button>
    </div>
  )

  if (isLoading) {
    return (
      <Container className="px-6 py-4">
        <Text className="text-ui-fg-subtle">Loading rule…</Text>
      </Container>
    )
  }

  // Only a rule that never loaded gets the failure page. A rule already on
  // screen whose refresh failed keeps its page, and the notice of the action
  // that started the refresh, with the failure said and every action off.
  if (!rule) {
    return (
      <div className="flex flex-col gap-y-3">
        {back}
        <Container className="px-6 py-4">
          <Text className="text-ui-fg-error">Failed to load the rule{error ? `: ${(error as Error).message}` : ""}</Text>
        </Container>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-y-3">
      {back}
      {/* Keyed by version, so a notice or a half-typed confirmation never carries over to another version. */}
      <RulePage
        key={rule.id}
        rule={rule}
        history={history ?? []}
        sources={sources ?? []}
        refreshing={isFetching}
        refreshError={error ? (error as Error) : null}
        onRetry={() => void refetch()}
      />
    </div>
  )
}
