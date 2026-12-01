import type { Context } from "@medusajs/framework/types"
import {
  EmitEvents,
  InjectManager,
  InjectTransactionManager,
  MedusaContext,
  MedusaService,
} from "@medusajs/framework/utils"
import {
  CottageFoodProfile,
  CottageFoodSalesEntry,
  CottageFoodLabel,
  ALLERGEN_LABELS,
  type MajorAllergen,
  type SalesEntrySource,
} from "./models"
import {
  planJurisdictionBackfill,
  profileCreateInput,
  profileIdsNamingState,
  profileUpdateInput,
  type JurisdictionBackfillSummary,
  type JurisdictionCodeChange,
  type ProfileJurisdictionRow,
} from "./jurisdiction"
import {
  startOfDayInZone,
  startOfWeekInZone,
  startOfPermitYearInZone,
  daysUntil,
  calendarDateInZone,
  calendarDaysBetween,
  expiryDateOf,
} from "./utils/time"
import {
  RULE_KEYS,
  allergenDetailsOf,
  allergenKeys,
  composeLabelLines,
  ingredientNames,
  labelDrift,
  labelProfileLines,
  missingFromLabel,
  ruleAdvisories,
  ruleNote,
  ruleSnapshotOf,
  statementForSeller,
  takeLabelRuleSnapshot,
  type CottageFoodRuleView,
  type LabelFields,
} from "./rules"

/** Medusa bigNumber fields come back as numbers, strings, or BigNumber-ish objects. */
function toNumber(value: unknown): number {
  if (value === null || value === undefined) return 0
  if (typeof value === "number") return Number.isFinite(value) ? value : 0
  if (typeof value === "string") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  if (typeof value === "object") {
    const numeric = (value as { numeric?: unknown }).numeric
    if (numeric !== undefined) return toNumber(numeric)
    const raw = (value as { value?: unknown }).value
    if (raw !== undefined) return toNumber(raw)
  }
  return 0
}

/** Null unless the value is a real, positive limit. Zero is not a limit. */
function toLimit(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = toNumber(value)
  return n > 0 ? n : null
}

export interface RecordSaleInput {
  seller_id: string
  source?: SalesEntrySource
  source_id?: string | null
  occurred_at?: Date | string
  amount_cents?: number
  meal_count?: number
  counts_toward_annual?: boolean
  counts_toward_meals?: boolean
  note?: string | null
  metadata?: Record<string, unknown> | null
}

export type ExpiryStatus = "unset" | "ok" | "expiring_soon" | "expired"

export interface ExpiryView {
  status: ExpiryStatus
  expires_at: string | null
  days_until: number | null
  /**
   * The calendar date the expiry stands for (`YYYY-MM-DD`). Only when the
   * caller asked for `expiryAsDate` (FF_PLATES_V1 on), where `days_until`
   * counts calendar days from today in the seller's timezone to this date.
   */
  expires_on?: string | null
}

/**
 * How a caller wants the snapshot read, apart from the rules.
 *
 * `expiryAsDate` (Plates pilot, Phase 6): read the permit and food-handler
 * expiry as dates, counted in calendar days in the seller's timezone. Every
 * caller passes FF_PLATES_V1 here (the vendor compliance route, the botanical
 * compliance overview and the vendor-quest substrate), so with the flag on
 * they all count one way and with it off they all answer what they did
 * before Phase 6. It is separate from the rule view because the count has
 * nothing to do with a state's rules: a caller that reads no rules still has
 * to agree with the dashboard.
 */
export interface ComplianceReadOptions {
  expiryAsDate?: boolean
}

export interface MeterView {
  /** Null when the seller hasn't declared this limit — render nothing. */
  cap: number | null
  used: number
  /** Null when there's no cap to be a percentage of. */
  pct: number | null
  remaining: number | null
}

export interface ComplianceSnapshot {
  has_profile: boolean
  profile: Record<string, unknown> | null
  operation_type: string | null
  /** Whether meal meters are meaningful for this operation. */
  tracks_meals: boolean
  annual: MeterView & {
    period_start: string | null
    period_end: string | null
    on_platform_cents: number
    self_reported_cents: number
  }
  today: MeterView & { date: string | null }
  this_week: MeterView & { week_start: string | null }
  permit: ExpiryView
  food_handler: ExpiryView
  /**
   * Plain-language notes. Advisory only — nothing downstream may treat these
   * as a gate, and this service never returns a "blocked" verdict.
   */
  advisories: string[]
  /** Only when the caller passed a rule view: the seller's state and how far FBM has read its sources. */
  jurisdiction?: CottageFoodRuleView["jurisdiction"]
  /** Only when the caller passed a rule view: what the sources say about the rows a seller's state may not have. */
  rule_notes?: { annual_cap: ReturnType<typeof ruleNote>; food_handler: ReturnType<typeof ruleNote> }
}

type SqlManager = {
  execute(sql: string, params: unknown[], method: "all"): Promise<Record<string, unknown>[]>
}

const managerOf = (sharedContext: Context): SqlManager => sharedContext.transactionManager as unknown as SqlManager

/** How far ahead a permit/cert expiry starts being called out. */
const EXPIRY_WARNING_DAYS = 30

/** Percentages of a declared cap at which an advisory is raised. */
const CAP_ADVISORY_THRESHOLDS = [100, 90, 75]

/**
 * Cottage Food service.
 *
 * Owns a home-based food seller's self-declared compliance profile, the ledger
 * of sales counted against the limits they declared, and their product labels.
 *
 * The governing constraint on this module: **it never blocks a sale.** There is
 * no method here that returns a pass/fail verdict, and nothing in it is wired
 * into cart validation. The seller is the authority on their own compliance;
 * FBM counts accurately and shows them the number. Advisories are strings meant
 * for a human to read, not flags for code to branch on.
 *
 * All limits are optional. A seller who declares nothing gets a working profile
 * with every meter hidden, and no advisories.
 */
class CottageFoodModuleService extends MedusaService({
  CottageFoodProfile,
  CottageFoodSalesEntry,
  CottageFoodLabel,
}) {
  /** A seller's profile, or null if they haven't set one up. */
  async getProfileForSeller(sellerId: string) {
    const [profile] = await this.listCottageFoodProfiles({ seller_id: sellerId })
    return profile ?? null
  }

  /**
   * Create or update a seller's profile. One profile per seller.
   *
   * Both branches go through the generated create and update below, which is
   * where `jurisdiction_code` is derived from `state_code`.
   */
  async upsertProfileForSeller(
    sellerId: string,
    data: Record<string, unknown>
  ) {
    const existing = await this.getProfileForSeller(sellerId)
    if (existing) {
      return this.updateCottageFoodProfiles({ id: existing.id, ...data })
    }
    return this.createCottageFoodProfiles({ ...data, seller_id: sellerId })
  }

  // ---- jurisdiction_code: derived here, on every profile write ----
  //
  // Plates pilot, Phase 4 (docs/PLATES_SC_PILOT_PLAN.md). The derivation sits
  // on the generated create and update themselves, not in a route helper: a
  // helper covers the routes that remember to call it, and these two methods
  // are what every writer reaches, whether it is `upsertProfileForSeller`, a
  // script or a spec calling `createCottageFoodProfiles` directly. The rule
  // is in `./jurisdiction.ts`. It refuses nothing: text that does not read as
  // a state saves with a null code.

  /** Generated create, with `jurisdiction_code` derived from each row's `state_code`. A passed-in code is dropped. */
  // @ts-expect-error - override parent method (declared as a property on the generated base; same as hawala-ledger/service.ts)
  async createCottageFoodProfiles(data: any, ...rest: any[]): Promise<any> {
    return this.persistProfiles_("create", profileCreateInput(data), rest)
  }

  /**
   * Generated update. A row that names `state_code` carries the code it reads
   * as (null clears both); a row that does not leaves the code alone. A
   * passed-in code is dropped.
   *
   * It carries the decorators the generated method carries, because it has
   * taken over that method's place as the outermost call. The generated update
   * checks for events to emit when its own call returns, and the ORM only
   * raises them when it flushes. Under the transaction below the flush comes
   * later, at this method's commit, so without `@EmitEvents` here every
   * profile update stopped emitting `cottage-food-profile.updated` (measured
   * by the phase's review; nothing subscribes yet, and a module that goes
   * quiet is a trap for whoever subscribes next). With it the event leaves
   * after the commit, as it did before the override, and nothing is emitted
   * inside a caller's own transaction, as before.
   */
  @InjectManager()
  @EmitEvents()
  // @ts-expect-error - override parent method (declared as a property on the generated base; same as hawala-ledger/service.ts)
  async updateCottageFoodProfiles(data: any, @MedusaContext() sharedContext: Context = {}): Promise<any> {
    return this.updateProfilesInTransaction_(profileUpdateInput(data), sharedContext)
  }

  /**
   * The update, with the rows whose state is being written locked first.
   *
   * The ORM reads a row, compares, and writes only the columns that differ
   * from what it read. Two saves of one profile at once could each read
   * ("SC", US-SC); one writes ("NC", US-NC), the other wants ("South
   * Carolina", US-SC), sees the code unchanged from its own read, writes the
   * state alone, and the row ends up ("South Carolina", US-NC): a state with
   * another state's code. Taking the row lock before the ORM reads makes the
   * second save read what the first one committed, so it writes both columns.
   * Measured on Postgres in `cottage-food-seller-jurisdiction.spec.ts`.
   *
   * The table lock comes first and is the one the update itself takes (ROW
   * EXCLUSIVE). `SELECT ... FOR UPDATE` alone takes a weaker one, and a
   * transaction that locks the table against writers and then updates rows
   * (`rekey-member-keyed-store-data.ts` does) could get in between: it would
   * wait for this row while this waited for its table lock, and Postgres
   * would end one of them. Asking for the update's own lock up front means a
   * save never holds a row while it waits for the table.
   *
   * Only id-keyed rows that name a state are locked: a write that does not
   * name one writes neither column. The `{ selector, data }` form derives the
   * code like any other and is not serialised this way; nothing calls it for
   * profiles.
   */
  @InjectTransactionManager()
  protected async updateProfilesInTransaction_(
    data: any,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<any> {
    const ids = profileIdsNamingState(data)
    if (ids.length) {
      const manager = managerOf(sharedContext)
      await manager.execute(`LOCK TABLE "cottage_food_profile" IN ROW EXCLUSIVE MODE`, [], "all")
      await manager.execute(
        `SELECT "id" FROM "cottage_food_profile" WHERE "id" IN (${ids.map(() => "?").join(", ")}) ORDER BY "id" FOR UPDATE`,
        ids,
        "all"
      )
    }
    return this.persistProfiles_("update", data, [sharedContext])
  }

  /**
   * The one path to the generated persistence for profiles. Named so a spec
   * can shadow exactly this and see what the two methods above hand it, on the
   * real prototype.
   */
  private persistProfiles_(op: "create" | "update", data: any, rest: any[]): Promise<any> {
    return op === "create"
      ? super.createCottageFoodProfiles(data, ...rest)
      : super.updateCottageFoodProfiles(data, ...rest)
  }

  /**
   * Bring every profile's `jurisdiction_code` to what its `state_code` reads
   * as: the rows that were saved before the column existed, and any row whose
   * code was written around this service. For the operator's script
   * (`src/scripts/backfill-cottage-food-jurisdiction.ts`); the migration that
   * adds the column writes no row.
   *
   * A dry run unless `apply`: it reads, plans and returns, and never reaches
   * the writer. With `apply`, each planned row is written by its own
   * statement, in its own short transaction, so no seller's save waits on this
   * for longer than one row's update, and a run that stops partway has done
   * nothing a second run has to undo. The write sets `jurisdiction_code` and
   * nothing else (not `state_code`, not `updated_at`: the seller did not edit
   * anything), and only while the row still holds the state and code that were
   * read; a row a seller saved in between is left as they left it and reported
   * as skipped. Soft-deleted rows are included, so one restored later comes
   * back with its code. A second run plans nothing.
   */
  async backfillJurisdictionCodes(opts: { apply: boolean }): Promise<JurisdictionBackfillSummary> {
    const plan = planJurisdictionBackfill(await this.readProfileJurisdictions_())
    const summary: JurisdictionBackfillSummary = {
      apply: opts.apply,
      scanned: plan.scanned,
      unchanged: plan.unchanged,
      written: [],
      would_write: [],
      skipped: [],
      unparseable: plan.unparseable,
    }
    if (!opts.apply) {
      summary.would_write = plan.changes
      return summary
    }
    for (const change of plan.changes) {
      if (await this.writeJurisdictionCode_(change)) summary.written.push(change)
      else summary.skipped.push(change)
    }
    return summary
  }

  /** Every profile row's id, seller, state and code, soft-deleted rows included, in id order. */
  @InjectTransactionManager()
  protected async readProfileJurisdictions_(
    @MedusaContext() sharedContext: Context = {}
  ): Promise<ProfileJurisdictionRow[]> {
    const rows = await managerOf(sharedContext).execute(
      `SELECT "id", "seller_id", "state_code", "jurisdiction_code" FROM "cottage_food_profile" ORDER BY "id"`,
      [],
      "all"
    )
    return rows as ProfileJurisdictionRow[]
  }

  /**
   * Set one row's code, if the row still holds the state and the code the
   * plan was made from. True when it was written.
   */
  @InjectTransactionManager()
  protected async writeJurisdictionCode_(
    change: JurisdictionCodeChange,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    const written = await managerOf(sharedContext).execute(
      `UPDATE "cottage_food_profile"
          SET "jurisdiction_code" = ?
        WHERE "id" = ?
          AND "state_code" IS NOT DISTINCT FROM ?
          AND "jurisdiction_code" IS NOT DISTINCT FROM ?
    RETURNING "id"`,
      [change.to, change.id, change.state_code, change.from],
      "all"
    )
    return written.length === 1
  }

  /**
   * Record a counted sale.
   *
   * Idempotent on `(source, source_id)` for platform sources so a subscriber
   * retry can't double-count. Manual entries carry no source id and are always
   * appended — a seller recording two cash sales of the same amount on the same
   * day is recording two real sales.
   */
  async recordSale(input: RecordSaleInput) {
    const source: SalesEntrySource = input.source ?? "medusa_order"
    const sourceId = input.source_id ?? null

    if (sourceId) {
      const [existing] = await this.listCottageFoodSalesEntries({
        source,
        source_id: sourceId,
      })
      if (existing) return existing
    }

    const profile = await this.getProfileForSeller(input.seller_id)

    return this.createCottageFoodSalesEntries({
      seller_id: input.seller_id,
      profile_id: profile?.id ?? null,
      source,
      source_id: sourceId,
      occurred_at: input.occurred_at
        ? new Date(input.occurred_at)
        : new Date(),
      amount_cents: input.amount_cents ?? 0,
      meal_count: input.meal_count ?? 0,
      counts_toward_annual: input.counts_toward_annual ?? true,
      counts_toward_meals: input.counts_toward_meals ?? true,
      note: input.note ?? null,
      metadata: (input.metadata ?? null) as Record<string, unknown> | null,
    })
  }

  /**
   * Append a compensating entry for a refunded or cancelled order.
   *
   * The original entry is left untouched: the ledger is a history of what was
   * counted, and rewriting it would lose the fact that the sale happened at
   * all. Returns null when there's nothing to reverse, or when the entry has
   * already been reversed.
   */
  async reverseSale(source: SalesEntrySource, sourceId: string) {
    const [original] = await this.listCottageFoodSalesEntries({
      source,
      source_id: sourceId,
    })
    if (!original) return null

    const [alreadyReversed] = await this.listCottageFoodSalesEntries({
      reverses_entry_id: original.id,
    })
    if (alreadyReversed) return alreadyReversed

    return this.createCottageFoodSalesEntries({
      seller_id: original.seller_id,
      profile_id: original.profile_id ?? null,
      source,
      // Null so the unique (source, source_id) index doesn't collide with the
      // entry being reversed; the link is carried by reverses_entry_id.
      source_id: null,
      occurred_at: new Date(),
      amount_cents: -toNumber(original.amount_cents),
      meal_count: -(original.meal_count ?? 0),
      counts_toward_annual: original.counts_toward_annual,
      counts_toward_meals: original.counts_toward_meals,
      reverses_entry_id: original.id,
      note: `Reversal of ${source} ${sourceId}`,
      metadata: null,
    })
  }

  /**
   * The single view model behind every cottage-food surface: the vendor
   * dashboard, the botanical compliance center, and the onboarding recap.
   *
   * Safe to call for a seller with no profile — returns an empty snapshot with
   * every meter hidden rather than throwing.
   *
   * `ruleView` is the seller's view of their state's rules (Plates pilot,
   * Phase 6), passed by a caller that has built one (the vendor compliance
   * route, with FF_PLATES_V1 on). With it `advisories` add what the rules
   * say about the seller's declarations, and `jurisdiction` and `rule_notes`
   * are added.
   *
   * `options.expiryAsDate` (FF_PLATES_V1, passed by every caller) reads the
   * expiry dates as dates: `days_until` is calendar days from today in the
   * seller's timezone to the date the seller entered, the permit is expired
   * the day after that date rather than on its eve, and `expires_on` is
   * added.
   *
   * With neither, the snapshot is what it was before Phase 6, field for
   * field. Nothing a rule says changes a meter or refuses anything.
   */
  async getComplianceSnapshot(
    sellerId: string,
    now: Date = new Date(),
    ruleView?: CottageFoodRuleView,
    options: ComplianceReadOptions = {}
  ): Promise<ComplianceSnapshot> {
    const profile = await this.getProfileForSeller(sellerId)

    if (!profile) {
      const empty: ComplianceSnapshot = {
        has_profile: false,
        profile: null,
        operation_type: null,
        tracks_meals: false,
        annual: {
          cap: null, used: 0, pct: null, remaining: null,
          period_start: null, period_end: null,
          on_platform_cents: 0, self_reported_cents: 0,
        },
        today: { cap: null, used: 0, pct: null, remaining: null, date: null },
        this_week: { cap: null, used: 0, pct: null, remaining: null, week_start: null },
        permit: { status: "unset", expires_at: null, days_until: null },
        food_handler: { status: "unset", expires_at: null, days_until: null },
        advisories: [],
      }
      if (options.expiryAsDate) {
        empty.permit.expires_on = null
        empty.food_handler.expires_on = null
      }
      if (ruleView) {
        empty.jurisdiction = { ...ruleView.jurisdiction }
        empty.rule_notes = { annual_cap: ruleNote(ruleView, RULE_KEYS.annualCap), food_handler: ruleNote(ruleView, RULE_KEYS.foodHandler) }
      }
      return empty
    }

    const tz = profile.timezone || "America/New_York"
    const annualCap = toLimit(profile.annual_sales_cap_cents)
    const dailyCap = toLimit(profile.daily_meal_cap)
    const weeklyCap = toLimit(profile.weekly_meal_cap)

    const periodStart = startOfPermitYearInZone(
      now,
      tz,
      profile.cap_period_start_month || 1
    )
    const periodEnd = startOfPermitYearInZone(
      now,
      tz,
      profile.cap_period_start_month || 1,
      1
    )
    const dayStart = startOfDayInZone(now, tz)
    const weekStart = startOfWeekInZone(now, tz)

    // One read covering every window. The week can start before the permit
    // year does (a permit year that begins mid-week), so take the earliest.
    const fetchFrom = new Date(
      Math.min(periodStart.getTime(), weekStart.getTime(), dayStart.getTime())
    )
    const entries = await this.listCottageFoodSalesEntries(
      { seller_id: sellerId, occurred_at: { $gte: fetchFrom } },
      { order: { occurred_at: "DESC" } }
    )

    let annualUsed = 0
    let onPlatform = 0
    let selfReported = 0
    let todayMeals = 0
    let weekMeals = 0

    for (const entry of entries) {
      const occurredAt = new Date(entry.occurred_at as unknown as string)
      const amount = toNumber(entry.amount_cents)
      const meals = entry.meal_count ?? 0

      if (
        entry.counts_toward_annual &&
        occurredAt >= periodStart &&
        occurredAt < periodEnd
      ) {
        annualUsed += amount
        if (entry.source === "manual") selfReported += amount
        else onPlatform += amount
      }

      if (entry.counts_toward_meals) {
        if (occurredAt >= dayStart) todayMeals += meals
        if (occurredAt >= weekStart) weekMeals += meals
      }
    }

    const permit = options.expiryAsDate
      ? expiryOnDate(profile.permit_expires_at, now, tz)
      : expiryView(profile.permit_expires_at, now)
    const foodHandler = options.expiryAsDate
      ? expiryOnDate(profile.food_handler_expires_at, now, tz)
      : expiryView(profile.food_handler_expires_at, now)
    const tracksMeals =
      profile.operation_type === "HOME_KITCHEN" ||
      profile.operation_type === "BOTH"

    const snapshot: ComplianceSnapshot = {
      has_profile: true,
      profile: profile as unknown as Record<string, unknown>,
      operation_type: profile.operation_type,
      tracks_meals: tracksMeals,
      annual: {
        ...meter(annualUsed, annualCap),
        period_start: periodStart.toISOString(),
        period_end: periodEnd.toISOString(),
        on_platform_cents: onPlatform,
        self_reported_cents: selfReported,
      },
      today: { ...meter(todayMeals, dailyCap), date: dayStart.toISOString() },
      this_week: {
        ...meter(weekMeals, weeklyCap),
        week_start: weekStart.toISOString(),
      },
      permit,
      food_handler: foodHandler,
      advisories: [],
    }

    snapshot.advisories = buildAdvisories(snapshot)
    if (ruleView) {
      const labels = ruleView.rules.length
        ? ((await this.listCottageFoodLabels({ seller_id: sellerId })) as unknown as LabelFields[])
        : []
      snapshot.advisories.push(...ruleAdvisories(ruleView, profile, labels))
      snapshot.jurisdiction = { ...ruleView.jurisdiction }
      snapshot.rule_notes = {
        annual_cap: ruleNote(ruleView, RULE_KEYS.annualCap),
        food_handler: ruleNote(ruleView, RULE_KEYS.foodHandler),
      }
    }
    return snapshot
  }

  /** A seller's ledger, newest first. */
  async listSalesForSeller(sellerId: string, limit = 100, offset = 0) {
    return this.listCottageFoodSalesEntries(
      { seller_id: sellerId },
      { order: { occurred_at: "DESC" }, take: limit, skip: offset }
    )
  }

  /**
   * Create a label, snapshotting the producer/disclosure lines off the profile
   * as they read right now.
   *
   * With a `ruleView` (FF_PLATES_V1 on) the snapshot also takes what the
   * label is made under: the seller's ID and state, and the rules
   * (`rule_snapshot`), including the reviewed statement verbatim. A draft
   * statement is never put on a label. Nothing a rule says refuses the label.
   */
  async createLabelForSeller(
    sellerId: string,
    data: Record<string, unknown>,
    ruleView?: CottageFoodRuleView,
    now: Date = new Date()
  ) {
    return this.createCottageFoodLabels({
      ...data,
      seller_id: sellerId,
      ...(await this.labelSnapshotFields(sellerId, ruleView, now)),
    })
  }

  /**
   * The profile lines a label copies when it is made, and again when the
   * seller asks for a refresh. Without a `ruleView` these are the four lines
   * the module copied before Phase 6, and nothing else.
   */
  async labelSnapshotFields(
    sellerId: string,
    ruleView?: CottageFoodRuleView,
    now: Date = new Date()
  ): Promise<Record<string, unknown>> {
    const profile = await this.getProfileForSeller(sellerId)
    const fields: Record<string, unknown> = { ...labelProfileLines(profile) }
    if (ruleView) {
      fields.registration_id_snapshot = profile?.registration_id ?? null
      fields.jurisdiction_code_snapshot = profile?.jurisdiction_code ?? null
      fields.rule_snapshot = takeLabelRuleSnapshot(ruleView, profile ?? null, now)
    }
    return fields
  }

  /**
   * Compose a label into the block a seller prints and sticks on the jar.
   *
   * Returns the structured pieces alongside a plain-text rendering. Sections
   * the seller hasn't filled in are omitted rather than stubbed, so the output
   * never invents a disclosure sentence or a permit number.
   *
   * The text is composed from what is stored on the label (its fields, the
   * profile lines and, with Phase 6, the rule snapshot it was made under),
   * never from the rules as they stand now: a printed label keeps reading as
   * printed, through a rule's new version or withdrawal and through the flag
   * being switched off again. A label that could be made before Phase 6 (no
   * snapshot, no allergen details) composes to the same text it did then.
   *
   * Without a `ruleView` (FF_PLATES_V1 off) the answer has the keys it had
   * before Phase 6. With one it adds the seller's allergen details, the
   * statement on file (a draft is offered for copying, never printed), the
   * missing list built from the rules, and `drift`: how the rules have moved
   * since the label was made. It reports drift; it does not rewrite the label.
   */
  async renderLabel(labelId: string, ruleView?: CottageFoodRuleView, now: Date = new Date()) {
    const label = await this.retrieveCottageFoodLabel(labelId)
    const fields = label as unknown as LabelFields
    const snapshot = ruleSnapshotOf(fields)

    const ingredients = ingredientNames(fields)
    const allergens = allergenKeys(fields).map((a: MajorAllergen) => ALLERGEN_LABELS[a])
    const text = composeLabelLines(fields, snapshot).join("\n")
    // Surface what's missing so the builder UI can prompt — as a checklist for
    // the seller, never as a validation failure.
    const missingItems = missingFromLabel(fields, snapshot, ruleView)
    const missing = missingItems.map((item) => item.text)

    if (!ruleView) {
      return { label, ingredients, allergens, text, missing }
    }

    const profile = await this.getProfileForSeller(label.seller_id)
    return {
      label,
      ingredients,
      allergens,
      text,
      missing,
      allergen_details: allergenDetailsOf(fields),
      missing_items: missingItems,
      statement: statementForSeller(ruleView, snapshot, profile?.label_disclosure_text ?? null),
      jurisdiction: { ...ruleView.jurisdiction },
      drift: labelDrift(fields, snapshot, ruleView, profile ?? null, now),
    }
  }
}

/** Build a meter view; an absent cap yields no percentage and no remainder. */
function meter(used: number, cap: number | null): MeterView {
  if (!cap) return { cap: null, used, pct: null, remaining: null }
  return {
    cap,
    used,
    pct: Math.round((used / cap) * 1000) / 10,
    remaining: cap - used,
  }
}

function expiryView(
  expiresAt: Date | string | null | undefined,
  now: Date
): { status: ExpiryStatus; expires_at: string | null; days_until: number | null } {
  if (!expiresAt) return { status: "unset", expires_at: null, days_until: null }
  const date = new Date(expiresAt as string)
  if (Number.isNaN(date.getTime())) {
    return { status: "unset", expires_at: null, days_until: null }
  }
  const days = daysUntil(date, now)
  const status: ExpiryStatus =
    days < 0 ? "expired" : days <= EXPIRY_WARNING_DAYS ? "expiring_soon" : "ok"
  return { status, expires_at: date.toISOString(), days_until: days }
}

/**
 * Expiry read as a date (Plates pilot, Phase 6), for callers that pass
 * `expiryAsDate` (FF_PLATES_V1 on). The stored value is the date the seller entered (a date-only value is
 * stored at UTC midnight, `expiryDateOf`); today is the date it is now in the
 * seller's timezone. A permit that expires on December 1 has 0 days left all
 * of December 1, wherever the seller is, and is expired from December 2. A
 * timezone `Intl` cannot read is read as UTC, as the meters read it; nothing
 * here throws.
 */
function expiryOnDate(
  expiresAt: Date | string | null | undefined,
  now: Date,
  timeZone: string
): ExpiryView {
  if (!expiresAt) return { status: "unset", expires_at: null, days_until: null, expires_on: null }
  const date = new Date(expiresAt as string)
  if (Number.isNaN(date.getTime())) {
    return { status: "unset", expires_at: null, days_until: null, expires_on: null }
  }
  const expiresOn = expiryDateOf(date, timeZone)
  const days = calendarDaysBetween(calendarDateInZone(now, timeZone), expiresOn)
  const status: ExpiryStatus =
    days < 0 ? "expired" : days <= EXPIRY_WARNING_DAYS ? "expiring_soon" : "ok"
  return { status, expires_at: date.toISOString(), days_until: days, expires_on: expiresOn }
}

function formatUsd(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  })}`
}

/**
 * Plain-language notes for the seller.
 *
 * Deliberately non-directive: these report a number the seller declared and
 * where they stand against it. They do not tell the seller to stop selling,
 * and nothing consumes them as a gate.
 */
function buildAdvisories(s: ComplianceSnapshot): string[] {
  const out: string[] = []

  if (s.annual.cap && s.annual.pct !== null) {
    const threshold = CAP_ADVISORY_THRESHOLDS.find((t) => s.annual.pct! >= t)
    if (threshold === 100) {
      out.push(
        `You've recorded ${formatUsd(s.annual.used)} against the ${formatUsd(
          s.annual.cap
        )} annual cap you declared — you're over it.`
      )
    } else if (threshold) {
      out.push(
        `You've recorded ${formatUsd(s.annual.used)} of the ${formatUsd(
          s.annual.cap
        )} annual cap you declared (${s.annual.pct}%).`
      )
    }
  }

  if (s.tracks_meals && s.today.cap && s.today.pct !== null) {
    if (s.today.pct >= 100) {
      out.push(
        `Today's meals are at ${s.today.used} against the ${s.today.cap} you declared.`
      )
    } else if (s.today.pct >= 75) {
      out.push(
        `${s.today.used} of ${s.today.cap} meals recorded for today — ${s.today.remaining} left against your declared limit.`
      )
    }
  }

  if (s.tracks_meals && s.this_week.cap && s.this_week.pct !== null && s.this_week.pct >= 75) {
    out.push(
      `${s.this_week.used} of ${s.this_week.cap} meals recorded this week.`
    )
  }

  if (s.permit.status === "expired") {
    out.push(`Your permit's recorded expiry date has passed.`)
  } else if (s.permit.status === "expiring_soon") {
    out.push(`Your permit expires in ${s.permit.days_until} days.`)
  }

  if (s.food_handler.status === "expired") {
    out.push(`Your food handler certification's recorded expiry date has passed.`)
  } else if (s.food_handler.status === "expiring_soon") {
    out.push(
      `Your food handler certification expires in ${s.food_handler.days_until} days.`
    )
  }

  return out
}

export default CottageFoodModuleService
