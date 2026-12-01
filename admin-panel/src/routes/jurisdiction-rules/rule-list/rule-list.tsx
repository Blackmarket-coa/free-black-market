import { Badge, Button, Container, Heading, Table, Text } from "@medusajs/ui"
import { Link, useSearchParams } from "react-router-dom"

import type { AdminJurisdictionCoverage, AdminJurisdictionRule } from "@custom-types/jurisdiction-rule"
import { useJurisdictionCoverage, useJurisdictionRules } from "@hooks/api/jurisdiction-rules"
import { CoverageBadge, StandingBadge, linkClass } from "@routes/jurisdiction-rules/rule-parts"
import {
  KIND_LABELS,
  citedDocuments,
  correctionPending,
  documentDateText,
  formatTimestamp,
  groupRules,
  programLabel,
  reviewerText,
} from "@routes/jurisdiction-rules/rule-review"
import type { RuleGroup } from "@routes/jurisdiction-rules/rule-review"

/**
 * Jurisdiction rules: every rule FBM holds about selling food made at home,
 * grouped by state and program, with where each stands and who signed it off
 * (`GET /admin/jurisdiction-rules`, `GET /admin/jurisdiction-coverage`).
 *
 * The owner signs every South Carolina rule off here before `FF_PLATES_V1` is
 * turned on for sellers (decided 2026-11-17). By default it shows the versions
 * in force; "Show history" adds superseded and withdrawn versions.
 *
 * Nothing on this screen decides whether a seller can sell.
 */

const CoverageSummary = ({ coverage }: { coverage: AdminJurisdictionCoverage }) => {
  const required = coverage.required_rule_keys.length
  const missing = coverage.required_keys_not_reviewed

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Text size="small" className="text-ui-fg-subtle">
          Coverage
        </Text>
        <CoverageBadge status={coverage.status} />
        <Text size="small" className="text-ui-fg-subtle">
          {required === 0
            ? "No rule keys are required yet."
            : missing.length === 0
              ? `All ${required} required rules have a reviewed version in force.`
              : `${missing.length} of ${required} required rules have no reviewed version in force.`}
          {coverage.status_changed_at && <> Status since {formatTimestamp(coverage.status_changed_at)}.</>}
        </Text>
      </div>
      {missing.length > 0 && (
        <Text size="xsmall" className="text-ui-fg-subtle font-mono">
          Not yet reviewed: {missing.join(", ")}
        </Text>
      )}
    </div>
  )
}

const SourceCell = ({ rule }: { rule: AdminJurisdictionRule }) => (
  <ul className="flex flex-col gap-0.5">
    {citedDocuments(rule).map((d) => (
      <li key={d.source_id}>
        {d.name}
        <span className="text-ui-fg-subtle"> · {documentDateText(d.document_date)}</span>
      </li>
    ))}
  </ul>
)

const ReviewedCell = ({ rule }: { rule: AdminJurisdictionRule }) => {
  const reviewer = reviewerText(rule)
  if (!reviewer) return <span className="text-ui-fg-subtle">Not reviewed</span>

  return (
    <>
      <div>{reviewer}</div>
      <div className="text-ui-fg-subtle">{formatTimestamp(rule.reviewed_at)}</div>
    </>
  )
}

const RuleGroupSection = ({ group, all }: { group: RuleGroup; all: AdminJurisdictionRule[] }) => (
  <div className="flex flex-col gap-3 px-6 py-4">
    <div className="flex flex-col gap-1">
      <Heading level="h2">
        {group.jurisdiction_name ? `${group.jurisdiction_name} (${group.jurisdiction_code})` : group.jurisdiction_code}
        {" · "}
        {programLabel(group.program)}
      </Heading>
      {group.coverage ? (
        <CoverageSummary coverage={group.coverage} />
      ) : (
        <Text size="small" className="text-ui-fg-subtle">
          Coverage could not be read for this jurisdiction.
        </Text>
      )}
    </div>

    {group.rows.length === 0 ? (
      <Text size="small" className="text-ui-fg-subtle">
        No rules on file.
      </Text>
    ) : (
      <Table>
        <Table.Header>
          <Table.Row>
            <Table.HeaderCell>Rule</Table.HeaderCell>
            <Table.HeaderCell>Version</Table.HeaderCell>
            <Table.HeaderCell>Status</Table.HeaderCell>
            <Table.HeaderCell>Source document · date</Table.HeaderCell>
            <Table.HeaderCell>Reviewed by · on</Table.HeaderCell>
            <Table.HeaderCell />
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {group.rows.map((rule) => (
            <Table.Row key={rule.id} data-standing={rule.standing}>
              <Table.Cell>
                <div className="font-mono text-xs">{rule.rule_key}</div>
                <div className="text-ui-fg-subtle txt-small">{KIND_LABELS[rule.kind] ?? rule.kind}</div>
              </Table.Cell>
              <Table.Cell>v{rule.version}</Table.Cell>
              <Table.Cell>
                <div className="flex flex-wrap gap-1">
                  <StandingBadge standing={rule.standing} />
                  {correctionPending(rule, all) && (
                    <Badge size="2xsmall" color="blue">
                      Correction pending
                    </Badge>
                  )}
                </div>
              </Table.Cell>
              <Table.Cell className="txt-small">
                <SourceCell rule={rule} />
              </Table.Cell>
              <Table.Cell className="txt-small">
                <ReviewedCell rule={rule} />
              </Table.Cell>
              <Table.Cell>
                <Link to={`/jurisdiction-rules/${rule.id}`} className={linkClass}>
                  Open
                </Link>
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    )}
  </div>
)

export const RuleList = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const showHistory = searchParams.get("history") === "1"
  const { rules, isLoading, error } = useJurisdictionRules()
  const { jurisdictions, error: coverageError } = useJurisdictionCoverage()
  const all = rules ?? []
  const coverage = jurisdictions ?? []
  const groups = groupRules(all, coverage, { history: showHistory })
  const notOpened = coverage.filter((c) => !c.opened).length

  return (
    <Container className="divide-y p-0">
      <div className="flex flex-wrap items-start justify-between gap-4 px-6 py-4">
        <div className="max-w-3xl">
          <Heading>Jurisdiction rules</Heading>
          <Text size="small" className="text-ui-fg-subtle">
            What FBM&apos;s archived sources say about selling food made at home, one rule at a time, with who checked
            each rule&apos;s wording against its sources. Open a rule to read it against its sources and sign it off.
            Rules are information: nothing here decides whether a seller can sell.
          </Text>
        </div>
        <Button
          size="small"
          variant="secondary"
          onClick={() => setSearchParams(showHistory ? {} : { history: "1" })}
        >
          {showHistory ? "Show current versions only" : "Show history"}
        </Button>
      </div>

      <div className="px-6 py-3">
        <Text size="small" className="text-ui-fg-subtle">
          {showHistory
            ? "Showing every version on file, superseded and withdrawn ones included, newest first."
            : "Showing the versions in force: per rule, the reviewed version and any draft awaiting review. A rule with every version withdrawn shows its newest."}
          {coverage.length > 0 && notOpened > 0 && (
            <> The other {notOpened} jurisdictions (states and DC) have no rules on file and read not covered.</>
          )}
        </Text>
      </div>

      {isLoading && <Text className="px-6 py-4">Loading…</Text>}
      {error && (
        <Text className="text-ui-fg-error px-6 py-4">Failed to load jurisdiction rules: {(error as Error).message}</Text>
      )}
      {coverageError && (
        <Text className="text-ui-fg-error px-6 py-4">
          Failed to load coverage: {(coverageError as Error).message}
        </Text>
      )}
      {!isLoading && !error && groups.length === 0 && (
        <Text className="text-ui-fg-subtle px-6 py-4">
          No jurisdiction rules are on file. A jurisdiction is opened by its seed script, which records its archived
          sources and draft rules.
        </Text>
      )}

      {groups.map((group) => (
        <RuleGroupSection key={`${group.jurisdiction_code}-${group.program}`} group={group} all={all} />
      ))}
    </Container>
  )
}
