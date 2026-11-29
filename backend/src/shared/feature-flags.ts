/**
 * Phase 0 feature-flag registry.
 *
 * Flags default to false and are enabled via environment variables.
 */

export const PHASE0_FEATURE_FLAGS = {
  POS_V1: "FF_POS_V1",
  WEIGHT_PRICING_V1: "FF_WEIGHT_PRICING_V1",
  PICK_PACK_V1: "FF_PICK_PACK_V1",
  INVOICING_V1: "FF_INVOICING_V1",
  CHANNEL_SYNC_V1: "FF_CHANNEL_SYNC_V1",
  MERCHANT_SUPPORT_V1: "FF_MERCHANT_SUPPORT_V1",
  FRAUD_MONITORING_V1: "FF_FRAUD_MONITORING_V1",
  MANAGED_ONBOARDING_V1: "FF_MANAGED_ONBOARDING_V1",
  TRAINING_RESOURCES_V1: "FF_TRAINING_RESOURCES_V1",
  PROMO_CAMPAIGNS_V1: "FF_PROMO_CAMPAIGNS_V1",
  // Vendor Quest engine + its opt-in substrate/vertical modules. Each is
  // independently adoptable; enabling one never forces another.
  VENDOR_QUESTS_V1: "FF_VENDOR_QUESTS_V1",
  PRODUCTION_LEDGER_V1: "FF_PRODUCTION_LEDGER_V1",
  PRODUCTION_COSTING_V1: "FF_PRODUCTION_COSTING_V1",
  FUND_ACCOUNTING_V1: "FF_FUND_ACCOUNTING_V1",
  AID_NETWORK_V1: "FF_AID_NETWORK_V1",
  DOCUMENT_VAULT_V1: "FF_DOCUMENT_VAULT_V1",
  NURSERY_VERTICAL_V1: "FF_NURSERY_VERTICAL_V1",
  // Vendor cash advances (hawala-ledger `VendorAdvance`), quiescent under
  // Posture A pending legal review — docs/POSTURE_A_COMPLIANCE.md § "Existing
  // models documented as quiescent". Default off: the `/vendor/hawala/advances`
  // routes and the vendor-panel "Get Advance" section stay dark until an
  // operator flips it deliberately.
  VENDOR_ADVANCES_V1: "FF_VENDOR_ADVANCES_V1",
  // Producer investment pools (hawala-ledger `InvestmentPool` / `Investment`),
  // quiescent under Posture A unless and until an offering is structured under
  // a securities exemption — docs/POSTURE_A_COMPLIANCE.md § "Existing models
  // documented as quiescent". The `/vendor/hawala/pools`, `/admin/hawala/pools`,
  // `/store/hawala/pools` and `/store/hawala/investments` routes were live
  // behind auth alone until 2026-09-09; same disposition, and the same default
  // as VENDOR_ADVANCES_V1, for the same reason.
  INVESTMENT_POOLS_V1: "FF_INVESTMENT_POOLS_V1",
  // The shared seller reminder rail (`shared/seller-reminders.ts`). Default
  // off, following the reasoning `FBM_AR_DUNNING_LIVE` records on the dunning
  // sweep: a reminder ladder that advances while nothing can be delivered
  // burns stages the vendor can never receive. Off, the rail reports what it
  // would send and records nothing, so every reminder stays sendable.
  SELLER_REMINDERS_V1: "FF_SELLER_REMINDERS_V1",
  // BMC Survival Programs, Phase 1 (docs/BMC_SURVIVAL_PROGRAMS.md §2-3):
  // nonprofit parity -- persisted partner-org records, IRS-file org
  // verification, the 0% transaction-kind fee rule on donations, and the
  // direct-charge donation path. Default off. The operator may not set this to
  // "true" for live money until counsel has cleared legal checkpoints L11
  // (representing a third party's tax status), L24 (custody shape) and L25
  // (commercial co-venturer status) in docs/legal/checkpoints.md. The flag
  // surfaces those checkpoints; it does not resolve them.
  NONPROFIT_PARITY_V1: "FF_NONPROFIT_PARITY_V1",
  // Shared-goal Coalitions on collective-campaign (Phase 1 item 3): a goal,
  // milestones, per-org roles and contributions, a public progress page and a
  // joint impact report. Money on this path is the NONPROFIT_PARITY_V1 direct
  // split, never the campaign escrow. Default off; L25 applies to any public
  // coalition fundraising page.
  SHARED_GOAL_COALITION_V1: "FF_SHARED_GOAL_COALITION_V1",
  // Consumer subscription lifecycle (docs/BLACK_MASK_LAUNCH_PLAN.md §5 F4):
  // a customer cancel or exhausted payment retries starts a grace period
  // (`past_due`), then `read_only` with a read/export entitlement — never
  // deletion — plus until-canceled subscriptions, only when the customer
  // affirmatively approves auto-renewal at purchase for a product marked
  // `subscription_until_canceled` (otherwise exactly one period, never
  // renewed; operator answer 2026-10-05, "renew upon approval").
  // The grace length is a setting (SUBSCRIPTION_GRACE_PERIOD_DAYS, per-product
  // `subscription_grace_period_days`), never a constant; with this flag on and
  // no length configured, each transition keeps today's behaviour and logs.
  // Default off. Consumer auto-renewal disclosure / online-cancellation rules
  // are a legal checkpoint the operator must clear before a paid launch; the
  // flag surfaces that, it does not resolve it.
  CONSUMER_SUBSCRIPTIONS_V1: "FF_CONSUMER_SUBSCRIPTIONS_V1",
  // Black Mask provisioning webhook channel (F3,
  // docs/BLACK_MASK_PROVISIONING_CONTRACT.md): a signed outbound notice to the
  // Black Mask provisioning service when a vault order is placed, renewed,
  // cancelled, fails payment or enters grace / read-only. Default off; with it
  // off nothing is enqueued, nothing is sent, and /admin/black-mask/* is 404.
  // It also needs BLACK_MASK_PROVISIONING_URL / _WEBHOOK_SECRET /
  // _WEBHOOK_KEY_ID / _SELLER_ID; any one unset keeps the channel a no-op.
  // Legal checkpoint L28 (the vault licence) gates the paid launch this flag
  // serves; the flag surfaces it and does not resolve it.
  BLACK_MASK_PROVISIONING_V1: "FF_BLACK_MASK_PROVISIONING_V1",
  // Black Mask F8: the $10/month all-access vendor plan (0% platform fee,
  // every vendor.* feature, 30-day trial). On, the self-serve ladder becomes
  // free + all_access; starter/pro/scale stay DEFINED so any assignment still
  // resolves its features and limits, but are no longer offered, listed on
  // /store/fee-schedule, or selectable through POST /vendor/plan/change. Off,
  // every surface offers exactly the free/starter/pro/scale ladder it did
  // before. Default off. Do not set before the fee-first split (F6) is live:
  // at 0% the platform still absorbs card processing on every sale.
  ALL_ACCESS_PLAN_V1: "FF_ALL_ACCESS_PLAN_V1",
  // Black Mask F6: the fee-first split (operator answer 2026-10-05 item 6,
  // "processing fee comes out of total then is split"). On, the card-
  // processing ESTIMATE (payout_config payment_processing_percent / _fixed,
  // 2.9% + 30c by default) is taken on the whole amount FBM's own Stripe
  // account charges for the order, deducted first, and the platform fee is
  // taken on what is left (`payout-breakdown/fee-first.ts`). The ledger gets a
  // processing leg ESCROW -> the dedicated card-processing account (a
  // PLATFORM_FEE-type system account owned by `processing`, never SETTLEMENT
  // nor the shared PLATFORM_FEE balance the plugin/referral disbursers draw
  // on); on a refund that leg is not reversed and the vendor's balancing leg
  // absorbs it. /store/fee-schedule publishes `processing` and the storefront
  // stops saying FBM absorbs processing. Off, every amount, ledger leg and
  // public sentence is exactly what it was. Default off; no vendors are live,
  // so the cut-over is the moment this is set. The rate never moves: this
  // changes the BASE the flat 3% is taken on, not the 3%.
  // Refund shortfall (decided 2026-10-06, operator answer item 20): the
  // refund always posts and records the gap as a vendor-shortfall leg, and
  // that receivable is recovered automatically from the vendor's next
  // earnings, and before any payout (`hawala-ledger/card-processing.ts`).
  // Recovery is NOT gated on this flag, so rolling it back never strands a
  // receivable. Card orders reach the ledger only with CARD_ORDER_LEDGER_V1
  // (SD-36) also set; without it the processing, shortfall and recovery legs
  // only run for wallet-funded orders.
  // CUT-OVER ORDER: deploy the storefront with NEXT_PUBLIC_FF_FEE_FIRST_SPLIT_V1
  // first (a fresh build has no cached /store/fee-schedule, and the twin
  // forces the fee-first wording even over a cached response without
  // `processing`), THEN set this. Roll back in the reverse order. Otherwise
  // pages may say "we absorb processing" for up to the 1h fetch cache while
  // settlement is fee-first.
  FEE_FIRST_SPLIT_V1: "FF_FEE_FIRST_SPLIT_V1",
  // The customer wallet (hawala-ledger USER_WALLET): GET/POST
  // /store/hawala/wallet, /deposit (Stripe ACH pull into the wallet),
  // /withdraw (ACH push out of it), /bank-accounts and /bank-accounts/link
  // (Financial Connections linking), and /transactions. A customer-held,
  // ACH-funded balance is the balance-holding outside a purchase→payout context
  // that Posture A rules out (docs/POSTURE_A_COMPLIANCE.md), and that doc's
  // InvestmentPool bullet has claimed since 2026-09-09 that `/store/hawala/
  // deposit` sat behind a flag when it did not; this flag closes that claim.
  // Default off (operator answer 2026-10-06): with it off every one of those
  // routes answers 404 feature_disabled BEFORE auth or a rate limiter runs, so
  // a signed-out and a signed-in caller get the same answer. The pools listing,
  // investments and carried-pool contributions keep their own flags
  // (INVESTMENT_POOLS_V1, NONPROFIT_PARITY_V1) and are not gated here. The
  // storefront twin is NEXT_PUBLIC_FF_CUSTOMER_WALLET_V1; set both together.
  CUSTOMER_WALLET_V1: "FF_CUSTOMER_WALLET_V1",
  // Card orders reach the hawala ledger (SD-36 / SD-39, operator answer
  // 2026-10-06). Off (default): unchanged — the legacy settlement read throws
  // on every order (SD-39), so nothing posts. On: an order paid through FBM's
  // own Stripe account is read correctly (lib/card-order-settlement.ts) and
  // settles once THAT order's money is captured — at placement if it already
  // is, on `payment.captured`, or in the reconciler job — with the purchase
  // leg debiting the card-clearing account (hawala-ledger/card-clearing.ts);
  // each order's refunds post as deltas back to clearing. No customer wallet
  // is created or touched. A Stripe Connect direct charge posts nothing (the
  // money is the partner's). Orders paid any other way keep the old path.
  // Backend only; no storefront twin. FIRST ENABLE back-settles every card
  // order placed in the last 7 days whose money was captured (the
  // reconciler's settle window); older card orders stay unsettled. Rollback
  // and re-enable are safe the same way: anything captured within the window
  // and missed is settled; refunds are checked for 180 days.
  CARD_ORDER_LEDGER_V1: "FF_CARD_ORDER_LEDGER_V1",
  // Vendors are paid from the hawala ledger (SD-41, operator decision
  // 2026-10-06 "FBM ledger drives Connect"; lib/ledger-connect-payouts.ts).
  // Off (default): unchanged — @mercurjs/b2c-core's nightly `daily-payouts`
  // job runs as before (FBM's same-named job hands straight to it), paying
  // each order to the seller's Stripe Connect account from Mercur's own
  // figures. On: FBM's job replaces it. Each night, for every seller with an
  // ACTIVE Mercur payout account on a US / USD Stripe account and no payout
  // hold, it books orders Mercur already paid out of the ledger (so nothing
  // is paid twice), requests a payout of what the ledger says is payable
  // (after card processing and refunds owed are recovered), and sends every
  // PROCESSING payout request — the vendor panel's too — as a Connect
  // transfer through Mercur's payout module, at most once each. A refused
  // transfer puts the money back on the ledger. Backend only; no twin.
  // CUT-OVER: set CARD_ORDER_LEDGER_V1 first (otherwise card orders never
  // reach SELLER_EARNINGS and nobody is paid), then this. ROLLBACK is a
  // one-way door once a ledger transfer has gone out: with this off again,
  // Mercur's job would pay every order without its own payout record, the
  // ones the ledger already paid included, so FBM's job refuses to hand to
  // Mercur's while any ledger-sent payout exists, and logs why.
  LEDGER_CONNECT_PAYOUTS_V1: "FF_LEDGER_CONNECT_PAYOUTS_V1",
  // A digital-product sale reaches its seller and the ledger (SD-48, the digital
  // half of SD-46 / F5). `create-digital-product-order` — behind
  // `/store/carts/:id/complete-digital`, `/v1/checkout/sessions/:id/page` and
  // Blackout's one-off listing checkout — completes the cart with Medusa's
  // `completeCartWorkflow`, not Mercur's split, so the order got no seller link
  // (the card ledger refuses it, the seller is never credited, BMC's 3% is never
  // taken) and its card payment was authorized and never captured. Off
  // (default): unchanged, and every new step returns before any read but the
  // paid check, which runs whatever this flag says (SD-53 (c)): an order that
  // owes money and has no payment at all is refused, flag on or off, with the
  // answer every FBM cart completion shares (409 `cart_completion_incomplete`,
  // lib/cart-completion.ts). On: the
  // cart's one seller is resolved before Medusa authorizes the payment session
  // and a cart with none or several is refused, so nothing is captured (on
  // Blackout's page the card is already authorized at Stripe by then, and that
  // hold is left to lapse); the order is linked to that seller and its FBM
  // Stripe payment is captured before the digital product order is created. A
  // refused capture fails the checkout: the authorization is cancelled and the
  // order and its seller link are removed, but Medusa keeps the cancelled
  // payment on the cart's payment collection; a retry with a new payment session
  // completes normally. A failure after the capture deletes the order through
  // `completeCartWorkflow`'s compensation, which then tries to refund the
  // capture — best effort only: if Stripe refuses the refund, Medusa logs it and
  // goes on, the card stays charged with no order, and the failed run's
  // `payment.captured` event is dropped, so the ledger has no record (SD-48 open
  // item; Stripe also keeps its fee on a refund that works). A replay — the
  // checkout run again on a cart it already completed — never re-enters
  // `completeCartWorkflow`, whose compensation would try to refund the captured
  // sale on any later failure, and refunds nothing: an order already linked and
  // captured is returned as it is; one its first completion left unlinked or
  // uncaptured is linked to its products' one seller and captured before
  // anything is delivered (a refused capture fails the retry; an order with no
  // single seller is neither linked nor captured), and one that owes money and
  // has no payment at all, which Medusa's workflow engine can leave when it
  // stops the first completion before the card is authorized, is refused
  // (SD-53; that check alone does not wait for this flag). The checkout holds
  // the cart's lock from first step to last (Medusa's in-memory provider: one
  // server process only). The steps are F5's functions, shared
  // (`workflows/subscription/steps/subscription-order-settlement.ts`). Settles
  // only with CARD_ORDER_LEDGER_V1 also set. Backend only; no twin. BEFORE
  // SETTING IT: every product sold through this checkout needs a Mercur seller
  // link — admin-created digital products (`POST /admin/digital-products`) get
  // none, and are refused until linked (SD-48 has the query) — and neither of
  // Stripe's payment_intent.amount_capturable_updated / payment_intent.succeeded
  // events may be sent to Medusa's webhook while this is on (SD-48).
  DIGITAL_ORDER_SETTLEMENT_V1: "FF_DIGITAL_ORDER_SETTLEMENT_V1",
  // Wellness KARMA for a SALE (SD-52): `class_sold_out` and
  // `membership_first_signup`, awarded by `subscribers/wellness-order-placed`
  // when an order sells a class ticket or a membership. That subscriber's
  // order read threw on every order until SD-52, so no sale has ever awarded
  // wellness KARMA; fixing the read restores registration and membership
  // creation, and this flag keeps the KARMA half where it was. Wellness KARMA
  // is PRODUCER-track XP, which the grower tier counts
  // (`progression/grower-karma.ts`), and docs/F7_FLAT_PAYOUT_INVENTORY.md §10
  // item 8 reserves to the operator when sales start accruing it, relative to
  // F7's copy change. Default off. Before setting it: SD-50 (no character
  // sheet can be created on a migrations-built database, so the XP never
  // reaches a total), and `membership_first_signup` is awarded on every
  // membership sale, not only a seller's first.
  WELLNESS_SALE_KARMA_V1: "FF_WELLNESS_SALE_KARMA_V1",
  // A ticket sale reaches its seller and the ledger (SD-48 open item (i)).
  // The storefront checks out every all-ticket cart through
  // `POST /store/carts/:id/complete-tickets` (`placeTicketOrder`), whose
  // `complete-cart-with-tickets` workflow completes the cart with Medusa's
  // `completeCartWorkflow`, not Mercur's split: the order got no seller link
  // and its FBM Stripe payment was authorized and never captured, exactly the
  // two gaps SD-48 closed for digital products. Off (default): unchanged —
  // every new step returns before any read, and the checkout keeps its old
  // 2 s / 10 s cart lock. On: the same settlement as
  // DIGITAL_ORDER_SETTLEMENT_V1, through the same shared steps
  // (`workflows/subscription/steps/subscription-order-settlement.ts`, sale
  // `ticket`): every line must be one seat — a ticket variant naming its
  // venue row, seat number and show date, quantity 1 — or the cart is
  // refused (400) before Medusa authorizes the payment session, on a replay
  // before anything is linked or captured (the storefront sends here any
  // cart whose lines all carry `metadata.show_date`, which a store client
  // sets; `steps/require-seated-ticket-cart.ts`); the cart's one seller is
  // resolved before Medusa authorizes the payment session and a cart with
  // none or several is refused (400; the storefront's Stripe button confirms
  // the card before it calls the route, so that hold is left to lapse, as on
  // Blackout's page under SD-48); the seats are validated, the order is
  // linked to that seller, the ticket purchases are created — the purchase's
  // unique index is the seat's lock — and only then is the card captured. A
  // seat already sold, or taken by another cart at the same moment (SD-48
  // (b)), is refused before the capture, so its authorization is cancelled,
  // not refunded. A refused capture fails the checkout: the ticket purchases
  // are deleted by their compensation (the seats are free again),
  // completeCartWorkflow's compensation deletes the order and cancels the
  // authorization, and the seller link is dismissed. The order's refetch
  // comes before the capture too. What still follows Stripe's capture: the
  // payment module's own `captured_at` write and collection update (inside
  // capturePaymentStep), then capturePaymentWorkflow's later steps (its order
  // read, the order transaction, the event) and the lock's release. If the
  // `captured_at` write fails, Stripe holds the money, Medusa records no
  // capture and attempts no refund, every retry is refused by Stripe, and no
  // SQL query can see it. A failure in the later steps undoes the
  // purchases and the seller link and keeps the capture: on a first checkout
  // the order is deleted and the capture refunded, best effort (SD-48 (b);
  // Stripe's fee on that capture is likely kept, not checked against FBM's
  // account); on a replay nothing refunds and the order stays live, captured
  // with no seat. With the flag on the seat check's own compensation
  // (Medusa's cancelOrderWorkflow) is not run: completeCartWorkflow's undoes
  // a first completion, and a replay's order is left for an operator. A
  // replay — the checkout run again on a cart already completed — never
  // re-enters `completeCartWorkflow` and so never registers its refund
  // compensation: a finished sale is returned as it is, one its first
  // completion left unlinked or uncaptured is linked, its seats sold, and
  // only then captured, and one that owes money with no payment is refused
  // (SD-53). With the flag on the checkout holds the cart lock for up to
  // 120 s and a second checkout waits up to 30 s (Medusa's own completion
  // lock), so a double submit replays instead of failing. Settles only with
  // CARD_ORDER_LEDGER_V1 also set. Backend only; no twin. BEFORE SETTING IT
  // (in addition to the list below): a reconciliation against Stripe — FBM
  // PaymentIntents in status succeeded whose Medusa payment has
  // `captured_at` IS NULL, or whose order is gone or holds no live ticket
  // purchase — because the `captured_at`-write failure above is invisible to
  // Medusa's tables; the SQL query in ticket-order-settlement.spec.ts
  // (`capturedTicketOrdersWithoutSeat`) covers only the later-step case.
  // And:
  // every ticket product needs a Mercur seller link (vendor-created ones get
  // one; `POST /admin/ticket-products` without `seller_id` does not, and is
  // refused until linked), a cart holding two sellers' tickets is refused
  // with the flag on, and neither of Stripe's
  // payment_intent.amount_capturable_updated / payment_intent.succeeded events
  // may be sent to Medusa's webhook while this is on (SD-48 (g)). Also before
  // setting it (the SD-48 (i) review's ledger row): an alert on a refund
  // Stripe refuses (SD-48 (b)) and on a captured ticket order with no live
  // ticket purchase (the query is the spec's `capturedTicketOrdersWithoutSeat`);
  // a decision on orders whose seats are sold and whose card is only
  // authorized (a crash before the capture; nothing sweeps them); a check that
  // a line's venue row, row type, seat number and show date belong to its
  // ticket variant — today only their presence is checked, so a store client
  // can name a dearer row on the cheapest variant, and with the flag on that
  // sale is captured and credited — or an explicit acceptance of that risk;
  // and a guard on a store client opening its Stripe session with
  // `capture_method: automatic`, which Stripe captures when the browser
  // confirms the card, before this checkout runs (the storefront never sets
  // it).
  TICKET_ORDER_SETTLEMENT_V1: "FF_TICKET_ORDER_SETTLEMENT_V1",
  // Plates pilot, South Carolina first (docs/PLATES_SC_PILOT_PLAN.md). Gates
  // what sellers are shown from the jurisdiction-rule store: `/vendor/plates/*`
  // answers 404 with it off. It does NOT gate the admin rule routes
  // (`/admin/jurisdiction-rules`, `-sources`, `-coverage`): the rules have to
  // be seeded and signed off before this is set, and a reviewed rule stays
  // reviewed with it off. Rules are information only; with the flag on or off,
  // nothing in the rule store blocks a sale or touches cart or checkout.
  // Default off. BEFORE SETTING IT: run src/scripts/seed-jurisdiction-rules.ts,
  // set JURISDICTION_RULE_REVIEWER_USER_IDS (unset means nobody can review), and
  // have a reviewer sign off all sixteen South Carolina rules so coverage
  // reads `covered`. The vendor-panel twin VITE_FF_PLATES_V1 arrives with the
  // panel phases; set the backend flag first.
  // Phase 4: it also decides whether the vendor cottage-food profile,
  // onboarding and compliance answers carry the profile's `jurisdiction_code`
  // (the seller's state as a code, derived from what they typed). Off, the
  // key is left out and those answers are what they were before the column;
  // the code is derived and stored either way, and nothing reads it to allow
  // or refuse anything.
  // Phase 6: it also decides whether the cottage-food routes read the rules
  // (api/vendor/cottage-food/_rules.ts builds the view only with it on): the
  // labels, checklist and compliance view for the seller, the Phase 6 fields
  // and columns in and out, expiry read as a date, the store's batched
  // GET /store/cottage-food/disclosures (404 off) and the producer
  // disclosure's permit lines. Off, those answers are what they were before
  // Phase 6, byte for byte (integration-tests/http/fixtures/cottage-food-flag-off-goldens.json).
  PLATES_V1: "FF_PLATES_V1",
  // The unified member portal's first release (R1) in the storefront's
  // `/user`: GET /store/portal/context, GET/PUT /store/portal/build and
  // POST /store/portal/build/apply (docs/contracts/unified-portal-v1.md,
  // docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md). Default off. Off, each of those
  // routes answers 404 `feature_disabled` BEFORE auth or a rate limiter runs,
  // so a signed-out and a signed-in caller get the same answer, and the
  // storefront renders today's `/user`. The `portal-build` module and its two
  // tables load whatever this says: they hold only what a member saved through
  // those routes, and are erased with the customer (lib/customer-data-registry).
  // R1 writes only the member's portal composition: no store, no entitlement,
  // no purchase or upgrade prompt, no XP. The storefront twin is
  // NEXT_PUBLIC_FF_UNIFIED_PORTAL_V1 (plan phase S5); set both together.
  // Before setting it: the playbook registry holds its 11 rows
  // (`SELECT count(*) FROM playbook`) and SD-144's pre-deploy query has run.
  UNIFIED_PORTAL_V1: "FF_UNIFIED_PORTAL_V1",
} as const

export type Phase0FeatureFlag = keyof typeof PHASE0_FEATURE_FLAGS

function envEnabled(name: string): boolean {
  return process.env[name] === "true"
}

export const featureFlagState = {
  isEnabled(flag: Phase0FeatureFlag): boolean {
    return envEnabled(PHASE0_FEATURE_FLAGS[flag])
  },
  snapshot(): Record<Phase0FeatureFlag, boolean> {
    return Object.fromEntries(
      Object.keys(PHASE0_FEATURE_FLAGS).map((flag) => [
        flag,
        envEnabled(PHASE0_FEATURE_FLAGS[flag as Phase0FeatureFlag]),
      ])
    ) as Record<Phase0FeatureFlag, boolean>
  },
}
