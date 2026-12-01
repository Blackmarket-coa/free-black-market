import { normalizeUsJurisdiction, type UsJurisdictionCode } from "../jurisdiction-rules/us-jurisdictions"

/**
 * A seller's jurisdiction as a code, read from the state they typed
 * (Plates pilot, Phase 4; docs/PLATES_SC_PILOT_PLAN.md).
 *
 * `cottage_food_profile.state_code` is the seller's own text: "SC", "South
 * Carolina", "s.c.". `jurisdiction_code` is the same state as an ISO 3166-2
 * code (`US-SC`), so that a later phase can look a state's rules up without
 * reading free text again. It is derived, never declared:
 *
 * - it is whatever {@link deriveJurisdictionCode} reads from the row's
 *   `state_code`, and every write through the module service that names a
 *   state carries the code with it, so the two are not written apart;
 * - anything that does not read as one of the fifty states or DC is null: a
 *   county, a territory, another country, a misspelling, nothing at all. Null
 *   is not an error and stops nothing; the seller's text is kept as typed;
 * - a value a caller passes for it is dropped, on a create and on an update.
 *
 * Information only. Nothing reads the column to allow or refuse anything.
 *
 * The only thing imported from the jurisdiction-rule store's directory is its
 * table of state names and codes, a pure function. This module never resolves
 * that store.
 */
export type ProfileJurisdictionCode = UsJurisdictionCode | null

/** The ISO 3166-2 code of the US state `stateCode` reads as, or null. Never throws. */
export function deriveJurisdictionCode(stateCode: unknown): ProfileJurisdictionCode {
  return normalizeUsJurisdiction(stateCode)
}

type Row = Record<string, unknown>

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * A profile row on its way to an INSERT: the code is what the row's own state
 * reads as. A row with no state gets null.
 */
export function profileRowForCreate(row: Row): Row {
  const { jurisdiction_code: _passedIn, ...rest } = row
  return { ...rest, jurisdiction_code: deriveJurisdictionCode(row.state_code) }
}

/**
 * A profile row on its way to an UPDATE.
 *
 * An update that names a state (null included: that is how a seller clears
 * it) carries the code that state reads as. An update that does not name one
 * leaves the code alone, since the state it was read from is not changing.
 * `state_code: undefined` is "not named": the key is taken out, so the state
 * and its code stay together whatever the ORM would have done with it.
 */
export function profileRowForUpdate(row: Row): Row {
  const { jurisdiction_code: _passedIn, state_code: state, ...rest } = row
  if (state === undefined) return rest
  return { ...rest, state_code: state, jurisdiction_code: deriveJurisdictionCode(state) }
}

/** What the generated create accepts: one row or a list of rows. */
export function profileCreateInput(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(profileCreateInput)
  return isRow(data) ? profileRowForCreate(data) : data
}

/**
 * What the generated update accepts: a row with its id, `{ selector, data }`,
 * or a list of either. The internal service reads an element as the selector
 * form when its `selector` is set, and so does this.
 */
export function profileUpdateInput(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(profileUpdateInput)
  if (!isRow(data)) return data
  if (data.selector) return { ...data, data: profileUpdateInput(data.data) }
  return profileRowForUpdate(data)
}

/**
 * The ids of an update's id-keyed rows that name a state, sorted: the rows
 * whose state and code are about to be written as a pair, which the service
 * locks before the ORM reads them. Takes what {@link profileUpdateInput}
 * returns.
 */
export function profileIdsNamingState(data: unknown): string[] {
  const ids = new Set<string>()
  for (const row of Array.isArray(data) ? data : [data]) {
    if (isRow(row) && !row.selector && typeof row.id === "string" && row.state_code !== undefined) ids.add(row.id)
  }
  return [...ids].sort()
}

/** The columns the backfill reads. */
export type ProfileJurisdictionRow = {
  id: string
  seller_id: string
  state_code: string | null
  jurisdiction_code: string | null
}

/** One row whose stored code is not what its stored state reads as. */
export type JurisdictionCodeChange = {
  id: string
  seller_id: string
  /** The seller's text, as stored. Read, never written. */
  state_code: string | null
  from: string | null
  to: ProfileJurisdictionCode
}

export type JurisdictionBackfillPlan = {
  scanned: number
  /** Rows already carrying what their state reads as (null for null included). */
  unchanged: number
  changes: JurisdictionCodeChange[]
  /** Rows whose state is filled in and does not read as a state. Their code is, or becomes, null. */
  unparseable: Array<{ id: string; seller_id: string; state_code: string }>
}

/**
 * What the backfill would write, from the rows as read. Pure.
 *
 * A row changes when its stored code differs from what its stored state reads
 * as: usually null to a code (a row older than the column), and also a code
 * that no longer matches its state (written around the service), which is
 * corrected or cleared. Run on its own output it plans nothing.
 */
export function planJurisdictionBackfill(rows: readonly ProfileJurisdictionRow[]): JurisdictionBackfillPlan {
  const plan: JurisdictionBackfillPlan = { scanned: rows.length, unchanged: 0, changes: [], unparseable: [] }
  for (const row of rows) {
    const to = deriveJurisdictionCode(row.state_code)
    const from = row.jurisdiction_code ?? null
    if (to === null && typeof row.state_code === "string" && row.state_code.trim() !== "") {
      plan.unparseable.push({ id: row.id, seller_id: row.seller_id, state_code: row.state_code })
    }
    if (from === to) {
      plan.unchanged += 1
      continue
    }
    plan.changes.push({ id: row.id, seller_id: row.seller_id, state_code: row.state_code ?? null, from, to })
  }
  return plan
}

export type JurisdictionBackfillSummary = {
  apply: boolean
  scanned: number
  unchanged: number
  /** Written (apply only). */
  written: JurisdictionCodeChange[]
  /** Would be written (dry run only). */
  would_write: JurisdictionCodeChange[]
  /**
   * Planned and not written (apply only): the row's state or code changed
   * between the read and the write, so whoever changed it has already written
   * the code that goes with the new state.
   */
  skipped: JurisdictionCodeChange[]
  unparseable: JurisdictionBackfillPlan["unparseable"]
}
