# Unified member portal: API contract v1 (`unified-portal-v1`)

> **Status:** C0 of [`docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md`](../UNIFIED_MEMBER_PORTAL_R1_PLAN.md) §8, written 2026-11-22 alongside B1 (the `portal-build` module). B1 exists in code; the three routes (B2, B3) and the storefront (S1–S5) do not. Where this document says what a route does, it says what B2/B3 must build. Where it names a function that does not exist yet, it says "B2 adds" or "B3 adds".
>
> **Binding inputs:** the owner's answers (plan §10): R1 ships in the compact view; the survey needs sign-in; the real task is "Open your stall", approved by an admin; no XP; no purchase or upgrade prompts; a vendor-only login may add a shopper profile to the same login, password-confirmed, behind the portal flag. And the December release's acceptance evidence ([`FBM_DECEMBER_LAUNCH_READINESS.md`](../FBM_DECEMBER_LAUNCH_READINESS.md) §4), mapped in §11.

Three routes, all on the customer's own data, all behind one flag:

| Route | Purpose | Backend phase | Storefront caller (S2, `lib/data/portal.ts`) |
|---|---|---|---|
| `GET /store/portal/context` | Facts about the signed-in login: its email-and-password address, the store it acts for and how, its seller application, its build summary | B2 | `retrievePortalContext` |
| `GET /store/portal/build` | The member's private draft, a server-computed preview of it, and the version last applied | B3 | `retrievePortalBuild` |
| `PUT /store/portal/build` | Replace the draft, if it is still at the revision the client read | B3 | `savePortalDraft` |
| `POST /store/portal/build/apply` | Save the previewed draft as the member's next build version, idempotently | B3 | `applyPortalBuild` |

Everything the backend decides lives in `backend/src/modules/portal-build/` (B1). The storefront's resolver (S3) turns those facts into capability states (§9) without recomputing any decision.

---

## 1. Conventions every route shares

**Transport.** The storefront calls these routes from its Next server only (S2's `"use server"` module), never from the browser, as `vendor-orders.ts` already does for seller calls. Each request carries:

- `Authorization: Bearer <customer JWT>`, the `_medusa_jwt` cookie's value read through `getAuthHeaders` (`storefront/src/lib/data/cookies.ts`). Never the seller token (`_fbm_seller_jwt`): one request, one bearer (plan §3).
- `x-publishable-api-key`, as on every `/store` route. Medusa refuses a `/store` request without it with 400 `not_allowed` (`@medusajs/framework` `ensure-publishable-api-key.js`). Not verified: whether that check runs before or after this contract's flag gate. S2 always sends the key, so the order cannot change what the storefront sees.
- `Content-Type: application/json` on `PUT` and `POST`.

**Middleware order (B2 and B3 add it to `backend/src/api/middlewares.ts`), copied from the hawala wallet entries (`api/store/hawala/_middlewares.ts`):**

1. `requireFeatureFlagMiddleware("UNIFIED_PORTAL_V1")`, first, in a method-less entry together with step 2. With the flag off, every caller gets the same 404 before anything is authenticated or counted.
2. `authenticate("customer", "bearer")`. Bearer only: the storefront never creates Medusa sessions.
3. A per-actor limiter keyed by `actorPathRateLimitKey` (`shared/rate-limiter.ts`), in verb-specific entries so a request the flag refuses is never counted. B3 adds two limiters: **120 requests per minute** per actor per path for context and build (`GET`, `PUT`), **10 per minute** for apply.

`nested-middleware-auth.unit.spec.ts` must pin all three (plan §8 unit tests).

**The login must still be live (decided here; B2 and B3 implement it).** `authenticate` only checks the JWT's signature, type and actor (`@medusajs/framework` `authenticate-middleware.js`). A customer JWT stays valid for up to 24 hours after its account is deleted. If the routes trusted the token alone, a deleted account's leftover token could write a new `portal_build` row after the erasure had removed the old one. So every route reads the **live** auth identity named by the token's `auth_identity_id` (`Modules.AUTH` `listAuthIdentities`, with `provider_identities`, as `api/shared/seller-registration.ts` does). It answers 401 `login_unlinked` (§2) when that identity no longer exists, or when its `app_metadata.customer_id` is not the token's `actor_id`. The context route needs the live identity anyway: approval adds `seller_id` to `app_metadata` after the customer's token was minted, so the token's own claims are stale.

**Paths carry no ids.** Every route acts on the caller alone, so there are no ids to guess and no existence oracle (CLAUDE.md, "Access control").

**Privacy.** Answers and display names are the member's private draft. No route, service or error message logs or quotes them:

- The schema's refusals name a field and the rule it broke, never the value (`answers.ts` `safeParsePortalAnswers`).
- A database error leaves `saveDraft` and `applyDraft` as `MedusaError(DB_ERROR, "portal-build: <operation> failed in the database (<pg code>).")`, without its own message (`service.ts` `withoutValues`). This matters because MikroORM writes every bound value into a failed query's message, and Medusa's error handler logs messages. It was measured: an integration run with a broken index logged a member's display name this way before the fix.
- B3's routes must not log request bodies either.
- Two limits on that sanitising: `withoutValues` passes any `MedusaError` through unchanged, and Medusa's `dbErrorMapper` turns an unknown-column error (42703) into a `MedusaError` that quotes the SQL text around the column. Neither can carry an answer today (the service writes only its own columns), but a schema drift could. More widely, the C0/B1 review measured that MikroORM inlines every parameter into a failed query's message for all queries, not only raw SQL, and that Postgres's own `detail` on a CHECK violation quotes the whole row; that is recorded as its own ledger row and not fixed here.
- The display name is shown to the member only. It accepts bidi overrides and names made only of zero-width characters; it must be normalised (and those refused) before anyone else is shown it.

**The account-deletion window.** `POST /store/customers/me/deletion` anonymises the customer record (step 2, which writes `metadata.deleted_at`), erases the registry, this module's two tables included (step 3), and only then revokes or unlinks the login (step 4, best-effort). Between steps 3 and 4, or forever after a step 4 that failed, the login still passes the live-login check, and a `PUT` would recreate a draft nothing erases. `saveDraft` therefore refuses, inside its one write statement, once the customer record carries `metadata.deleted_at` (`account_closed`, answered 401 `login_unlinked`). Step 2 is the deletion's load-bearing write and precedes step 3, so a save that passes the check commits before the marker exists and is erased by step 3, and every later save is refused. Reordering the deletion (revoke first) was the alternative. It was not chosen because it still leaves the window open whenever step 4 fails, and because it changes a route other units own. Apply cannot recreate anything: with no draft it is a `revision_conflict`.

**Error bodies.** Portal-specific refusals answer `{ "type": <code>, "message": <English sentence>, ...extras }`. Medusa's own middlewares keep their own bodies (below). B3 must **write** its 409 bodies itself, from the service's result union (§5). It must never throw `MedusaError.Types.CONFLICT`: Medusa's error handler replaces the code and message of every CONFLICT with a generic "The request conflicted with another request…" (`@medusajs/framework` `error-handler.js`), which would erase the difference between the three 409s below.

## 2. Error codes

| HTTP | Body | When | The storefront does |
|---|---|---|---|
| 404 | `{ "type": "feature_disabled", "message": "Feature flag FF_UNIFIED_PORTAL_V1 is disabled" }` | Flag off. Same answer for anyone (signed in or not), before auth or rate limiting. Pinned by `shared/__tests__/unified-portal-flag.unit.spec.ts`. | Renders today's `/user`. The flag fails closed. |
| 401 | `{ "message": "Unauthorized" }` (Medusa's `authenticate`) | No bearer; an invalid or expired JWT; a JWT for another actor type (seller, user); a customer JWT with no actor (an unregistered login). | The customer session is over: clear it, send the member to sign in. |
| 401 | `{ "type": "unauthorized", "code": "login_unlinked", "message": … }` | The token is valid, but its auth identity is gone or no longer links this customer (§1); or, on `PUT`, the customer record carries the account deletion's marker (`account_closed`, §1). | Same as the 401 above. |
| 403 | `{ "type": "portal_not_available", "message": … }` | **Reserved** for a cohort gate (plan "R1 rollout": "a customer group can act as a cohort gate"). Nothing emits it unless the owner asks for that gate (§12, Q4). | Same as `feature_disabled`, for this account only. |
| 400 | `{ "type": "invalid_data", "message": … }` | The body breaks the strict schema: an unknown field, an id outside the vocabulary, a repeated entry, an array over its cap, a revision that is not a whole number. On apply: a missing or malformed `Idempotency-Key`, or a `preview_digest` that is not 64 lowercase hex characters. | A client bug. Report it; never retry unchanged. |
| 422 | `{ "type": "draft_incomplete", "message": …, "missing": ["goals.main"] }` | Apply on a draft that does not yet say what apply needs (`answers.ts` `missingForApply`: the main goal). | Sends the member back to the survey step that is missing. |
| 409 | `{ "type": "revision_conflict", "message": …, "current_revision": 4 }` | `PUT` names a `base_revision` the draft has moved past, or `0` while a draft exists. Apply names a `revision` other than the draft's current one. | `GET` the build again, tell the member it changed on another device, let them redo the step. |
| 409 | `{ "type": "idempotency_key_reused", "message": … }` | Apply with an `Idempotency-Key` already used, by this customer, for a different request (another revision or digest). | A stale retry or a client bug. `GET` again; send a new key only for a new member action. |
| 409 | `{ "type": "preview_changed", "message": …, "preview_digest": "<current>" }` | Apply's `preview_digest` is not the digest of the decision recomputed now from the stored draft. Possible after a deploy that changed `decide.ts` or `explain.ts`. | `GET` again, show the new preview, ask the member to accept again. |
| 429 | `{ "message": "Too many requests, please try again later", "type": "rate_limit_exceeded", "retry_after": <seconds> }` plus a `Retry-After` header (`shared/rate-limiter.ts` `createRateLimiter`) | Over the budget in §1. | Waits `retry_after` seconds. |
| 5xx | Medusa's default | Anything else. | The page renders with a notice. Buying, orders, messages and settings never depend on these routes (plan §5). |

S2 maps every route to the `ok/failed` result pattern of `vendor-orders.ts`, keyed by the HTTP status and `type` above.

## 3. `GET /store/portal/context`

Facts only, read live. The storefront derives capability states from them (§9). Response `200`:

```json
{
  "contract": "unified-portal-v1",
  "login": { "email": "ada@example.com" },
  "store": {
    "link": "live",
    "name": "Ada's Garden",
    "handle": "adas-garden",
    "store_status": "ACTIVE",
    "role": "owner",
    "playbook": "harvest",
    "feature_keys": ["hasProducts", "hasSeasons", "hasHarvests"]
  },
  "application": { "status": "accepted", "submitted_at": "2026-11-20T15:04:05.000Z" },
  "build": { "draft_revision": 3, "applied_version": 1, "applied_at": "2026-11-21T09:00:00.000Z" }
}
```

`store` takes one of five shapes, by `link`:

```ts
type PortalStore =
  | { link: "none" }
  | { link: "live"; name: string; handle: string; store_status: "ACTIVE" | "INACTIVE" | "SUSPENDED";
      role: "owner" | "admin" | "member"; playbook: PlaybookId | null; feature_keys: UiFeatureKey[] }
  | { link: "removed" }
  | { link: "unmatched"; message: string }   // LINK_NEEDS_SUPPORT, verbatim
  | { link: "closed" }
```

| Field | Source in code |
|---|---|
| `contract` | The literal `"unified-portal-v1"`. A future incompatible version gets new routes or a new value. It never changes the meaning of this one. |
| `login.email` | `loginAddressOf(scope, auth_identity_id)` (`shared/seller-actor.ts`): the `entity_id` of the live identity's `emailpass` provider identity. It is `null` for a login with none (Blackout MAS), and then every `stall.*` action resolves `unavailable` with reason `no_password_login`. S1's step-up and S4's filing sign in as seller with this address and no other. |
| `store.link` | `resolveLinkedStore(scope, <live identity>.app_metadata, auth_identity_id).kind` (`shared/linked-store.ts`, SD-144). Read from the live identity, not the token's claims (§1). |
| `store.name`, `store.handle` | `linked.seller.name`, `linked.seller.handle`. Only when `live`. |
| `store.store_status` | `seller.store_status` (Mercur's `StoreStatus`) for `linked.seller.id`. |
| `store.role` | `member.role` (Mercur's `MemberRole`) for `linked.memberId`: the member the login acts as, by the rule both vendor gates apply (`resolveSellerActor`). An invited `member` sees their role; nobody else's appears. |
| `store.playbook` | `playbook_assignment.recipe_id` for `linked.seller.id`. It is `null` when none is assigned (a store approved while the registry was empty, before SD-151's backfill ran). |
| `store.feature_keys` | `effectiveFeatureKeysForSeller(<seller_metadata row>, playbook_assignment.recipe_id)` (`shared/extension-keys.ts`, B2), mirroring the vendor panel's `PlaybookProvider` as of commit `bcae2b23` on the main work branch (SD-151 (4)). A stored `enabled_extensions` array decides alone: only its UI feature keys count (`buildFeaturesFromExtensions`), so an array of only plugin slugs gives `[]`. Otherwise it is `defaultFeatureKeysForSeller({ vendor_type, playbook: playbook_assignment.recipe_id })`: the assigned playbook's defaults, else the `vendor_type`'s (`seller_metadata` has no playbook column). Ordered as `UI_FEATURE_KEYS`. These are tools the store **already has** (`acquisition: "owned"`). An approved single-role seller has `enabled_extensions` null and, when filed from the portal, `vendor_type` "general" (Stall), so the assignment is what makes these its playbook's tools, as the build promised (§8 `starting_tools`). That holds only with the panel at or after `bcae2b23`: a panel before it skipped the assignment and showed that seller Stall's tools. Measured by the C0/B1 review (`rv-portal/claims.ts`): without the assignment, the context disagrees with the build's promise for 9 of the 11 playbooks. |
| `store.message` | `LINK_NEEDS_SUPPORT` (`shared/linked-store.ts`), verbatim, only when `unmatched`. |
| `application` | The newest `request` (by `created_at`) whose `submitter_id` is one of the login's ids (its `auth_identity_id`, which FBM's registration records, or one of its provider identity ids, which Mercur's `POST /vendor/sellers` records; the same set `lib/login-shared.ts` `inspectLogin` uses) and whose `type` passes `isSellerRequestType` (`modules/request/validators.ts`). `status` is the request's own status (`pending`, `accepted`, `rejected`, `completed`, `cancelled`); `submitted_at` is its `created_at`, as ISO 8601. It is `null` when there is none. Nothing else of the request is projected: no reviewer note, no data. |
| `build.draft_revision` | `portalBuild.retrieveForCustomer(actor_id).build.draft_revision`, or `0` with no row. |
| `build.applied_version` | `…build.applied_version`, or `null`. |
| `build.applied_at` | `…applied.created_at`, or `null`. |

**Never projected:** seller, member or request ids; other members; payouts, Stripe or payment accounts; addresses; the draft's answers (they are on the build route only); anything about another login. B2 pins the projection with an **allowlist test** that fails on any extra key, at any depth.

**Agreement with the vendor gate (B2's integration spec).** For every link kind, the context must agree with what the same login's seller token gets from `/vendor/sellers/me`. When `live`, the store and member must be the ones `resolveSellerActor(scope, <that token's actor>, auth_identity_id)` returns. Every other kind is refused there: `none` with 403 "Seller is not active" (the token has no actor; Mercur's `checkSellerApproved`), `removed`, `closed` and `unmatched` with 401 (the vendor gate). The cases the spec must cover are listed in plan §8 B2.

## 4. `GET /store/portal/build`

The member's private draft, a preview computed now from it, and the version last applied. Response `200`:

```json
{
  "build": {
    "scope": "member",
    "draft": {
      "revision": 3,
      "answers": {
        "goals": { "main": "grow_or_make", "others": ["get_needs_met"] },
        "resources": { "selected": ["land", "time", "transportation"] },
        "participation": { "time": "some", "selling_with": "with_others" },
        "display_name": "Okra Queen"
      },
      "updated_at": "2026-11-22T10:00:00.000Z"
    },
    "preview": {
      "digest": "cbd0dd6576e252c4d9e1683af29c6c4e13fcb1089c91499ef97f8c6822c5cfa1",
      "apply_ready": true,
      "missing": [],
      "decision": { "…": "the decision in §7; this digest is of the §7 example" }
    },
    "applied": null
  }
}
```

| Field | Source in code |
|---|---|
| `scope` | `decision.scope`. Always `"member"` in v1 (§11, organization scope). |
| `draft.revision` | `portal_build.draft_revision`, or `0` with no row. |
| `draft.answers` | `portal_build.draft_answers`, read through `salvagePortalAnswers` (`answers.ts`): canonical form (§6), with any value the vocabulary no longer has dropped, or `{}` with no row. |
| `draft.dropped` | The field paths `salvagePortalAnswers` dropped (`[]` normally): a draft saved before a vocabulary or `RESOURCE_KEYS` change opens with what is still valid, rather than failing with a 400 the client would never retry. Never values. The storefront can say "some of your answers no longer apply" and the member saves again. Saving stays strict. |
| `draft.updated_at` | `portal_build.updated_at`: the draft's last save, or `null` with no row. Apply does not change it. |
| `preview.decision` | `decide(<draft.answers>)` (`decide.ts`), from the salvaged answers above. Computed on every read, including for an empty draft, which gives the buyer build with reason `no_answers`. |
| `preview.digest` | `decisionDigest(preview.decision)`: SHA-256 of the decision's canonical JSON (keys sorted at every depth, array order kept), as lowercase hex. Postgres `jsonb` reorders object keys, so key order is never significant. A decision read back from `portal_build_version.decision` has the same digest as when it was computed. |
| `preview.apply_ready`, `preview.missing` | `missingForApply(answers)` (`answers.ts`): `[]` means apply will accept this draft. |
| `applied` | `null`, or the row `portal_build_version` where `version = portal_build.applied_version`: `{ "version", "applied_at" (its created_at), "draft_revision", "answers", "decision" }`. These are the **stored** snapshots, never recomputed, so a later change to `decide.ts` never rewrites what a member applied. |

The storefront renders the preview's `decision` (destinations, the stall suggestion and its tools, reasons). It never computes its own (plan §4: "no third copy of the recommender").

## 5. `PUT /store/portal/build`

Replace the whole draft. Each survey step sends the complete answers object; this is not a patch. Request:

```json
{ "base_revision": 3, "answers": { "goals": { "main": "grow_or_make" }, "resources": { "selected": [] } } }
```

- `base_revision`: the `draft.revision` the client last read. Use `0` when the member has no draft.
- `answers`: §6's shape. Strict.

Response `200`: the `GET` body (§4) with the new revision, which is always `base_revision + 1`.

Errors: 400 `invalid_data`, 409 `revision_conflict` (with `current_revision`), and the shared 401/404/429.

**Backed by** `portalBuild.saveDraft(actor_id, { base_revision, answers })` (B1, `service.ts`), which returns:

```ts
type SaveDraftResult =
  | { ok: true; build: PortalBuildRow }
  | { ok: false; reason: "revision_conflict"; current_revision: number }
  | { ok: false; reason: "account_closed" }   // answered 401 login_unlinked (§1, the deletion window)
```

The service validates the answers itself (it throws Medusa's `invalid_data` on a refusal). It writes them as one compare-and-set statement: an `INSERT … ON CONFLICT DO NOTHING` from revision 0, otherwise `UPDATE … WHERE draft_revision = base_revision`. So of several saves from the same revision exactly one wins (measured on Postgres, §13).

## 6. Vocabulary and the draft answers

The canonical lists are in `backend/src/modules/portal-build/vocabulary.ts`. The storefront's copy (`storefront/src/lib/portal/survey-vocabulary.ts`, S3) is to be held to that file by a parity spec on the backend that reads the storefront file, as `playbook/__tests__/hours-framing.unit.spec.ts` reads its twin.

| Survey step | Field | Values |
|---|---|---|
| Your direction | `goals.main` (one), `goals.others` (any, without the main) | `get_needs_met`, `grow_or_make`, `offer_services`, `trade_goods`, `organize`, `help_others`. **Selling goals:** `grow_or_make`, `offer_services`, `trade_goods` (§12, Q1). |
| Your resources | `resources.selected` (any), `resources.unsure` (boolean) | The playbook module's **13** `RESOURCE_KEYS` (the same array registration and `POST /vendor/playbook/assign` accept). An empty selection means "none yet", which is valid. `unsure: true` means "not sure yet", with or without a selection. |
| How you'll take part | `participation.time` | `little`, `some`, `lots`, `unsure`. Collected; the v1 decision does not read it (§12, Q2). |
| | `participation.selling_with` | `solo`, `with_others`. Asked only when a selling goal is chosen; kept in the draft either way. |
| Your starting build | `stall.playbook`, `stall.roles` | The member's own choice over the suggestion: any of the 11 playbook ids. `roles` is optional, may include `playbook`, and must not repeat. Read only when a selling goal is chosen. |
| Enter the market | `display_name` | Optional, one line, at most 40 characters after trimming (counted as characters, not UTF-16 units). Shown to the member only in v1. |

Labels (`GOAL_LABELS`, `RESOURCE_LABELS` (`land` reads "Kitchen, land or growing space"), `TIME_LABELS`, `SELLING_WITH_LABELS`, `FEATURE_LABELS`) are English defaults the storefront may translate. `FEATURE_LABELS.hasSubscriptions` is "Recurring orders": the tool's purpose, without subscription wording.

**The draft answers' shape** (`answers.ts` `portalAnswersSchema`; `PORTAL_ANSWERS_SCHEMA_VERSION = 1`, stored beside it as `schema_version`):

```ts
type PortalAnswers = {
  goals?: { main?: GoalId; others?: GoalId[] }             // others ≤ 5, unique, never the main
  resources?: { selected?: ResourceKey[]; unsure?: boolean } // ≤ 13, unique
  participation?: { time?: TimeId; selling_with?: "solo" | "with_others" }
  stall?: { playbook: PlaybookId; roles?: PlaybookId[] }   // roles ≤ 11, unique
  display_name?: string                                     // ≤ 40 characters, one line
}
```

- Every field is optional, so a member can save at any step and stop anywhere. This is the "full private draft persistence" the readiness document asks for.
- Strict at every level: an unknown key is a 400.
- **Canonical form:** the service stores, decides and fingerprints the answers with every array in vocabulary order and the display name trimmed (an empty one is dropped). The same answers sent in another order are therefore stored identically and give the same digest. `GET` returns the canonical form.

## 7. The decision

`decide(answers)` (`decide.ts`) is pure and deterministic. It reads nothing but the canonical answers: no database, clock, flag or store. Whether a capability can be used now is the resolver's job (§9). Real output for the §4 draft:

```json
{
  "version": 1,
  "scope": "member",
  "selling": true,
  "destinations": ["stall.status", "market.browse", "exchanges.buying", "messages", "wishlist", "build"],
  "later": ["deliveries.carry"],
  "stall": {
    "recommended_playbook": "harvest",
    "alternatives": ["service", "cycle", "grove"],
    "playbook": "harvest",
    "roles": ["harvest"],
    "overridden": false,
    "feature_keys": ["hasProducts", "hasSeasons", "hasVolunteers", "hasDonations", "hasSubscriptions", "hasSupport", "hasHarvests", "hasPlots", "hasFarm"],
    "filing": {
      "playbook": "harvest",
      "roles": ["harvest"],
      "recommended_playbook": "harvest",
      "resources": ["land", "time", "transportation"]
    }
  },
  "reasons": [
    { "code": "main_goal", "params": { "goal": "grow_or_make", "goal_label": "Grow or make things" }, "text": "You want to grow or make things." },
    { "code": "selling_goal", "params": {}, "text": "Because you want to sell, your portal includes your stall. Opening one is an application that an organizer reviews; buying keeps working while you wait." },
    { "code": "resources_match", "params": { "playbook": "harvest", "resources": ["land", "time", "transportation"] }, "text": "You listed kitchen, land or growing space; time to give; and a vehicle or a way to move things. Of the 11 kinds of stall, Harvest makes the most of that." },
    { "code": "starting_tools", "params": { "roles": ["harvest"], "feature_keys": ["hasProducts", "hasSeasons", "hasVolunteers", "hasDonations", "hasSubscriptions", "hasSupport", "hasHarvests", "hasPlots", "hasFarm"] }, "text": "Once an organizer approves your stall, its vendor panel starts with these Harvest tools turned on: product listings, seasons, volunteer sign-ups, donations, recurring orders, customer support, harvest records, garden plots and farm profile." },
    { "code": "selling_with_others", "params": {}, "text": "You said you'll sell with other people. A stall can have more than one member, and you can invite them once it is open." },
    { "code": "deliveries_later", "params": { "capability": "deliveries.carry" }, "text": "You have a way to move things. Carrying deliveries for others comes later; nothing is set up for it now." }
  ]
}
```

Its digest is `cbd0dd6576e252c4d9e1683af29c6c4e13fcb1089c91499ef97f8c6822c5cfa1`. A member who chose only "Get what I need" gets `selling: false`, `stall: null`, `destinations: ["market.browse", "exchanges.buying", "messages", "wishlist", "build"]`, and the reasons `main_goal` and `buyer_only`.

| Field | Rule (source: `decide.ts` unless named) |
|---|---|
| `version` | `PORTAL_DECISION_VERSION`, currently `1`. Bumped when the shape changes. |
| `scope` | `"member"` in v1. |
| `selling` | True if any goal, main or other, is in `SELLING_GOAL_IDS`. |
| `destinations` | The `/user` entries, in order. Everyone gets `market.browse`, `exchanges.buying`, `messages`, `wishlist`, `build`. A selling build adds `stall.status`: first when the main goal sells, after `exchanges.buying` when only another goal does. |
| `later` | `["deliveries.carry"]` when `transportation` is among the resources (whether or not the member sells), else `[]`. Nothing is enrolled: the delivery opt-in stays in the vendor panel's Settings (plan §4; readiness §4: "no … delivery enrollment inferred"). |
| `stall` | `null` without a selling goal. Otherwise the fields below. |
| `stall.recommended_playbook`, `stall.alternatives` | `recommendPlaybookFromResources(resources.selected ?? [])` (`playbook/recommend-from-resources.ts`), **unchanged**: the recommender registration and the vendor panel's quiz use. With no resources every score is 0 and the simplest playbook, `stall`, wins. |
| `stall.playbook` | `answers.stall.playbook`, or the recommendation. |
| `stall.roles` | `playbook` first, then the member's other roles in playbook-id order. That is the order approval builds (`shared/seller-approval-service.ts` `playbookAssignmentFor`). |
| `stall.overridden` | `playbook !== recommended_playbook`, the meaning `playbook_assignment.overridden` has. |
| `stall.feature_keys` | `unionFeatureKeys(roles)` (`playbook/features.ts`), in `UI_FEATURE_KEYS` order. These are the tools approval turns on: for several roles it writes this union to `enabled_extensions`; for one role it writes `null`, which the vendor panel resolves to the assigned playbook's defaults, the same keys. That last step needs the panel at or after `bcae2b23` (main work branch, SD-151 (4)); see §3 `store.feature_keys`. |
| `stall.filing` | Exactly the survey fields `POST /auth/seller/register-request` takes (`api/vendor/register/validators.ts` `createSellerRegistrationSchema`), named as it names them. A unit spec parses it with that schema. Goals, participation and the display name never leave the portal. |
| `reasons` | `explain(answers, core)` (`explain.ts`), §8. |

## 8. Reasons

Each reason is `{ code, params, text }`. `code` and `params` are stable, for a storefront that translates; `text` is the English default. The order is fixed (`PORTAL_REASON_CODES`) and each code appears at most once.

| Code | When | `params` |
|---|---|---|
| `no_answers` | No goal at all. | — |
| `main_goal` | A main goal. | `goal`, `goal_label` |
| `buyer_only` | Some goal, none selling. | — |
| `selling_goal` | A selling goal. It says an organizer reviews the stall and that buying keeps working meanwhile, because SD-140 means every seller is approved by an admin. | — |
| `resources_none` / `resources_unsure` / `resources_match` | Selling, with no resources, with "not sure yet" and no resources, or with resources (named by their labels). | `playbook`, and for `resources_match` also `resources` |
| `chosen_playbook` | The member overrode the suggestion. | `playbook`, `recommended_playbook` |
| `starting_tools` | Selling: the tools approval turns on, for one role or all of several. For one role this is true only with the vendor panel at or after `bcae2b23` (main work branch, SD-151 (4)), which resolves the assignment; before it, the panel showed a portal-filed seller Stall's tools (§3 `store.feature_keys`). | `roles`, `feature_keys` |
| `selling_with_others` | Selling and `selling_with: with_others`. | — |
| `deliveries_later` | `transportation` among the resources. | `capability` |

**Wording rules**, enforced by `FORBIDDEN_WORDING` in `vocabulary.ts` over every label and over the reasons for more than 500 answer combinations (`explain.unit.spec.ts`):

- no purchase, upgrade, trial or subscription wording;
- no XP, levels, points or KARMA;
- nothing that assumes a group's size or how it decides. The playbook recommenders' own reasons ("You said solo and you decide", "member subscriptions") are not reused, because the resource survey asks neither (plan §1 item 8).

The time answer and the display name are never mentioned.

## 9. Capabilities, states and the resolver

Capability ids (`vocabulary.ts` `CAPABILITIES`). `acquisition` is `free` (anyone signed in) or `owned` (the store the login already acts for). There is no third value, so a purchasable capability cannot be written down (owner's answers: no purchase or upgrade prompts).

| Id | Kind | Acquisition | Offered by | Suggested storefront target |
|---|---|---|---|---|
| `market.browse` | destination | free | — | the market (`/[locale]`, categories) |
| `exchanges.buying` | destination | free | — | `/user/orders` |
| `messages` | destination | free | — | `/user/messages` |
| `wishlist` | destination | free | — | `/user/wishlist` |
| `build` | destination | free | — | `/user/build` |
| `stall.status` | destination | free | — | `/user/stall` |
| `stall.apply` | action | free | `stall.status` | the "Open your stall" form (§10) |
| `stall.application` | action | free | `stall.status` | application status card |
| `stall.open_tools` | action | owned | `stall.status` | the step-up form (§10) |
| `stall.orders` | action | owned | `stall.status` | the in-app seller inbox (`/vendor/orders` through `_fbm_seller_jwt`) |
| `stall.listings` | action | owned | `stall.status` | a deep link into the vendor panel |
| `deliveries.carry` | later | free | — | none in v1 |

**Deliberately absent:** cottage food, nursery, farm, costing, quests, XP and node-operator tools. R1 hides them (plan §5, blocked by SD-145, SD-146, SD-49, SD-51, SD-50, flags and plans). Adding one is a change to this contract. A vocabulary spec fails on any id that names one.

**States** (`CAPABILITY_STATES`): `available` (with `via`: `publishable_key`, `customer`, `seller_session` or `deep_link`), `needs_step_up`, `pending`, `suggested`, `unavailable` (with `reason`: `flag_off`, `not_linked`, `store_suspended`, `needs_support`, `blocked_by_ledger` (reserved; no v1 capability resolves to it), `no_password_login`, `later`).

**The resolver (S3, `storefront/src/lib/portal/capabilities.ts`)** is pure. Its inputs are the context (§3), the applied build (§4), the seller session (`none`, `same_login` or `other_login`, from S1's claims helpers: a `_fbm_seller_jwt` whose `auth_identity_id` equals the customer token's is `same_login`), and the storefront flags. Rows are evaluated top to bottom; the first match wins.

| Capability | Condition | State |
|---|---|---|
| any | the storefront flag for that destination is off | `unavailable` / `flag_off` |
| `market.browse` | — | `available` via `publishable_key` |
| `exchanges.buying`, `messages`, `wishlist`, `build`, `stall.status` | — | `available` via `customer` |
| `stall.apply`, `stall.application`, `stall.open_tools`, `stall.orders`, `stall.listings` | `login.email` is null | `unavailable` / `no_password_login` |
| `stall.application` | `link` is `none` or `removed`, and `application.status` is `pending` | `pending` |
| `stall.apply` | `link` is `removed`, and `application` is null or not `pending`; or `link` is `none`, and `application` is null, `rejected` or `cancelled` | `suggested` |
| `stall.apply`, `stall.application` | `link` is `none`, and `application.status` is `accepted` or `completed` | `unavailable` / `needs_support` |
| `stall.open_tools`, `stall.orders`, `stall.listings` | `link` is `live` and `store_status` is not `ACTIVE` | `unavailable` / `store_suspended` |
| `stall.open_tools`, `stall.orders` | `link` is `live`, and the seller session is `same_login` | `available` via `seller_session` |
| `stall.open_tools`, `stall.orders` | `link` is `live` otherwise (`none` or `other_login`) | `needs_step_up` |
| `stall.listings` | `link` is `live` | `available` via `deep_link` (the vendor panel signs in on its own) |
| every `stall.*` action | `link` is `unmatched` (show `store.message`) or `closed` | `unavailable` / `needs_support` |
| `stall.*` actions not matched above | e.g. `stall.orders` with no live store | `unavailable` / `not_linked` |
| `deliveries.carry` | — | `unavailable` / `later` |

`removed` may apply again because filing and approval treat it as no store (`shared/linked-store.ts`), whatever its last application said: an `accepted` or `completed` one was that store's, which the member has since left. `pending` comes only from a `pending` application: approval writes the login's link before it marks the request `accepted` (`shared/seller-approval-service.ts`), and `isUnfinishedApprovalOf` treats `accepted` and `completed` as finished, so an `accepted` application never means "link not written yet". So `none` with an `accepted` or `completed` application is an approved login whose link has gone, which support must look at, not a pending one (decided here; the C0/B1 review found the earlier "pending" row left a removed owner pending forever). `closed` is `needs_support` because registration refuses it with "Contact support to reopen it or to apply again" (`api/shared/seller-registration.ts`). An `other_login` seller session is ignored for every state; `/user` offers to sign that account out (plan §3).

**Render rules (plan §5).**

- `/user` lists the applied build's `destinations` in order. With no applied build it lists the buyer build's destinations.
- **`stall.status` follows the login, not only the build.** When `context.store.link` is `live`, `unmatched` or `closed`, `/user` shows `stall.status` whatever the build lists: right after `exchanges.buying` if the build does not list it, where the build puts it if it does. A store the login already has, or a link that needs support, is a fact about the login, not a choice in the survey. Without this, a seller who answered no selling goal (owner's answer 1's vendor-only logins among them) would have no tools card and no orders inbox, and readiness §4's "owned tools" would be out of reach (C0/B1 review).
- An `available` item shows live data or an honest empty state. `needs_step_up`, `pending` and `suggested` items show as action cards. The `stall.status` card shows its first non-`unavailable` action, or its `unavailable` reason.
- An `unavailable` item shows only when the build lists it: a `later` capability, or a destination whose flag is off. Anything else unavailable is hidden.
- Buying, orders, messages and settings never wait on the context route. If it fails, the page renders with a notice.

## 10. Apply, and the seller flows the contract relies on

### `POST /store/portal/build/apply`

Headers: `Idempotency-Key`, **required**, 16 to 128 characters from `[A-Za-z0-9_-]` (a UUID v4 fits; `service.ts` `IDEMPOTENCY_KEY_PATTERN`). S2 generates one per member action and reuses it on every retry of that action. Request:

```json
{ "revision": 3, "preview_digest": "cbd0dd6576e252c4d9e1683af29c6c4e13fcb1089c91499ef97f8c6822c5cfa1" }
```

- `revision`: the `draft.revision` the preview was computed from (at least 1).
- `preview_digest`: the `preview.digest` the member was shown.

Response: `201` for a new version, `200` for a replay. The body puts §4's `build` object (not the whole §4 body) beside what apply did: `{ "build": { "scope": …, "draft": …, "preview": …, "applied": … }, "applied": { "version": 1, "replayed": false } }`. The outer `applied` is the version this request wrote or replayed. `build.applied` is the version now applied, which after a replay can be a later one.

Errors: 400 `invalid_data`, 422 `draft_incomplete`, 409 `revision_conflict`, 409 `idempotency_key_reused`, 409 `preview_changed`, and the shared 401/404/429 (apply's budget is 10 a minute).

**Backed by** `portalBuild.applyDraft(actor_id, { revision, preview_digest, idempotency_key })` (B1), which returns:

```ts
type ApplyDraftResult =
  | { ok: true; version: PortalBuildVersionRow; replayed: boolean }
  | { ok: false; reason: "revision_conflict"; current_revision: number }
  | { ok: false; reason: "idempotency_key_reused" }
  | { ok: false; reason: "draft_incomplete"; missing: string[] }
  | { ok: false; reason: "preview_changed"; preview_digest: string }
```

In one transaction, holding a lock on the member's build row (`SELECT … FOR UPDATE`), it checks in this order:

1. **Replay or refusal by key.** If a version with this key exists for this customer, it is returned with `replayed: true` when the request's fingerprint matches, and refused (`idempotency_key_reused`) when it does not. This comes first, so a retry after the draft has moved on still gets its first answer. The fingerprint is `applyFingerprint` (`decide.ts`): SHA-256 of the canonical JSON of `{ preview_digest, revision }` (ADR-0002, "operation scope + request fingerprint"). Keys are scoped per customer; another customer's identical key is unrelated.
2. **Revision.** The draft must still be at `revision`. A customer with no draft is at revision 0, so the refusal reports `current_revision: 0`.
3. **Completeness.** `missingForApply(<stored draft>)` must be empty. The stored draft is read as GET reads it (`salvagePortalAnswers`), so a value the vocabulary has dropped since is dropped here too, and what is applied is what was previewed.
4. **Digest.** `preview_digest` must equal `decisionDigest(decide(<stored draft>))`. This makes "what the member accepted" exactly what they were shown, which is stronger than the plan's "a subset of what the preview allows" (§12, decisions).
5. **Write.** It inserts `portal_build_version` with `version = max(version) + 1` for the customer (soft-deleted rows counted, so a number is never reused), a snapshot of the stored answers and the decision, the key and the fingerprint. Then it sets `portal_build.applied_version`.

The unique indexes `(customer_id, idempotency_key)` and `(customer_id, version)` are the backstop for a writer that does not hold the row lock. The version insert is `ON CONFLICT DO NOTHING`, so Postgres waits for a concurrent insert of the same key or number. Once that insert commits, the service inserts nothing and reads the key again in the same transaction. The result is that apply's replay or refusal, or `revision_conflict` (measured, §13). The service does not catch a 23505 instead: Medusa's transaction wrapper rewrites a unique violation into an `invalid_data` sentence (`@medusajs/utils` `dbErrorMapper`), and the first version of this service, which looked for the Postgres code, never matched it (found by the backstop's own integration test).

**What apply writes:** one `portal_build_version` row and `portal_build.applied_version`. Nothing else: no store, entitlement, playbook, request or customer field changes, so rebuilding loses nothing (plan §5). The draft is untouched by apply, its `updated_at` included.

**What cannot change a version or reset a draft:** the service refuses every generated create, update, soft delete, restore and delete of either table (`service.ts`; measured on the registered instance). A hard delete of a build row would restart its revision at 0, so a stale client's `base_revision: 1` would be accepted again, and would null `applied_version` while version 1 still existed (C0/B1 review). Only the customer erasure removes rows, by SQL.

### Open stall tools (S1's step-up; no new backend route)

The member types their password. The server action `sellerStepUp` then:

1. calls `POST /auth/seller/emailpass` with `context.login.email`;
2. stores the returned token in `_fbm_seller_jwt` only if its `auth_identity_id` equals the customer token's and its `actor_id` is not empty (SD-126's rule);
3. otherwise discards it.

After that, seller calls go server to server with that bearer, as `vendor-orders.ts` does.

### Open your stall (S4's filing; no new backend route)

On `/user/stall` the member gives a store name, their name and their password. The server action then:

1. signs in with `POST /auth/seller/emailpass` (`context.login.email`), checks that the login matches, and sends `POST /auth/seller/register-request` with `name`, `member: { name, email: context.login.email }` and, when a build is applied, the four fields of `applied.decision.stall.filing`. It sends no `vendor_type`, no `node_operator_opt_in` and no goals.
2. throws the token away.

Answers to show:

- 201 or 200: "Application received; an organizer reviews new stalls". Not the backend's "Check your email…" text, which is wrong while SD-140 is open.
- 409 or 400: the backend's own message.
- 403 (body email is not the login's): cannot happen when `context.login.email` is used. If it does, show it as a support case.
- 429: wait a minute.
- 401 at sign-in: wrong password.

Every one of these calls spends the shared `/auth/*` sign-in limit (SD-58).

### "Use this login to shop too" (owner's answer 1; storefront only)

A vendor-only login confirms its password, then calls `POST /auth/customer/emailpass` (which returns an unregistered customer token) and `POST /store/customers` (the existing `createProfileAndRefresh`), behind the storefront's portal flag. **Not verified in B1:** that Medusa accepts a new customer on an auth identity whose `app_metadata` already holds `seller_id`, and keeps that `seller_id` when it adds `customer_id`. The repository merges JSON fields on update (plan §1 item 9), but no spec pins it. B2's identity spec (`portal-seller-application.spec.ts`) or S1 must.

## 11. The December acceptance evidence, mapped

| Readiness §4 asks | How v1 makes it achievable |
|---|---|
| **Member scope** | A build belongs to one customer (`portal_build.customer_id`, unique among live rows). Every route acts on the token's own actor, after the live-login check (§1). No ids in paths. |
| **Organization scope** | The store a login acts for is read with SD-144's rules (`context.store`: role, status, playbook and the tools it already has) and agrees with the vendor gate (B2's agreement spec). The organization is created by the real task ("Open your stall", whose filing carries the build's playbook and roles) and configured by admin approval (playbook plus the roles' feature union). In v1 a build never writes organization state. A build keyed by the store and edited by its owner or admins is not in v1 (§12, Q3); `scope: "member"` is in every response so that one can be added later without breaking clients. |
| **Preview** | Computed server-side on every `GET` and `PUT` (§4), with a digest. |
| **Apply** | §10: idempotent, versioned, and exactly what was previewed. |
| **Rebuild** | `PUT` a new draft, then apply it under a new key: version n+1. Earlier versions are immutable. The draft survives apply, so a member can change one answer and rebuild. |
| **Free and owned tools** | `acquisition` is `free` or `owned`; there is no purchasable value. The context lists only tools the store already has. Nothing prompts a purchase or an upgrade. |
| **Full private draft persistence** | Every survey step `PUT`s the complete answers. Partial drafts are valid. The draft resumes on any device. Only its customer can read it. It is exported to them and erased with them (`lib/customer-data-registry.ts`, measured, §13). No answer reaches a log. |
| **"A wizard milestone save is not a created/saved product"** | What the portal saves is a build version (a portal composition), and what the real task creates is a seller application that an admin approves into a store. Neither is presented as a product. If the release needs a saved product (a draft listing) as evidence, that is beyond R1 (§12, Q8). |

## 12. Open questions and decisions

**The owner's call.** Each item below has a default that is in effect now; none of these questions has been decided by the owner.

1. **Which goals are selling goals.** Default: `grow_or_make`, `offer_services`, `trade_goods`. `organize` and `help_others` do not add a stall, and R1 has no organizing or mutual-aid destination to give them.
2. **The time question.** The plan's survey asks it, but nothing in R1 uses it ("only what R1 uses", plan §4). Default: it is kept and stored, and nothing is inferred from it. The alternative is to drop it from the survey until something reads it.
3. **Organization-scoped builds.** Does "member/organization scope" in readiness §4 require a build keyed by the store, edited by its owner or admins, in R1? Default: no (§11). Such a build would write organization state, which R1 avoids.
4. **A cohort gate (403 `portal_not_available`).** Plan "R1 rollout" mentions a customer group as a cohort gate "if needed". Default: none, and nothing emits 403.
5. **Zero resources plus "offer a service" suggests Stall, not Service.** The recommender is reused unchanged (plan §4), and it ignores goals. A goal-aware tie-break would make the portal disagree with registration and the vendor panel's quiz. Default: unchanged.
6. **Filing without an applied build.** Default: allowed. The application then carries no playbook fields, and approval falls back to `stall`. The alternative is for S4 to require an applied build first.
7. **The display name.** Default: shown to the member only. Showing it to anyone else (a profile or a map) is a new decision, with its own privacy and moderation rules.
8. **"Saved product" evidence.** See §11, last row.

**Decided here, technically (reviewable, not the owner's call):**

- **401 for a dead login** (§1, `login_unlinked`) rather than 403: the credential no longer names a live customer, and the storefront's right response is to sign the member out. That leaves 403 for a gate that refuses a live customer.
- **422 for an incomplete draft**, not 400. The request is well-formed; the stored draft is not ready.
- **Digest equality, not a subset check, at apply**, because the preview is a pure function of the stored draft.
- **`PUT` replaces the whole draft** (no patch), compared and set by revision.
- **Idempotency keys are scoped per customer; the fingerprint covers `revision` and `preview_digest`.**
- **The unique indexes are partial (`WHERE deleted_at IS NULL`)**, as Medusa's DML makes every index. The service refuses soft deletes, so no live row can be shadowed.
- **No foreign key between the two tables:** the erasure deletes each table by `customer_id`, in registry order.
- **The deletion window is closed at the write** (§1), not by reordering the deletion.
- **A stored draft that no longer parses is salvaged, not refused:** invalid values are dropped on read (`draft.dropped`), saving stays strict, and `schema_version` stays 1 until a change needs a real migration.
- **`none` with an `accepted` or `completed` application is `needs_support`** (§9).
- **`stall.status` is shown for a live, unmatched or closed link whatever the build lists** (§9, render rules).
- **Soft-deleted rows:** the service refuses soft deletes, so none should exist. The registry entries keep Query exports, and say that a row soft-deleted by SQL would be erased but not exported (`lib/customer-data-registry.ts`). `exportVia: "sql"` is kept for tables Query cannot address at all.

## 13. What exists now (B1) and how it was measured

| Piece | File |
|---|---|
| Flag `UNIFIED_PORTAL_V1` → `FF_UNIFIED_PORTAL_V1`, default off | `backend/src/shared/feature-flags.ts`, `backend/.env.template` |
| Module key `PORTAL_BUILD_MODULE = "portalBuild"`; import it, never type it | `backend/src/modules/portal-build/index.ts` |
| Models and migration (`portal_build`, `portal_build_version`; no bigNumber) | `models/*.ts`, `migrations/Migration20261122000100CreatePortalBuild.ts` |
| Service: `retrieveForCustomer`, `saveDraft`, `applyDraft`; generated writes refused | `service.ts` |
| Answers schema, vocabulary, decision, reasons | `answers.ts`, `vocabulary.ts`, `decide.ts`, `explain.ts` |
| Registered | `backend/medusa-config.ts` (`marketplaceModules`) |
| Erasure and export: both tables `delete`, with a basis | `backend/src/lib/customer-data-registry.ts` |

**Proof, measured 2026-11-22:**

- **Unit:** 122 cases under `backend/src/modules/portal-build/__tests__/` and in `backend/src/shared/__tests__/unified-portal-flag.unit.spec.ts`. Every case was failed by at least one of 94 source mutations, each applied alone and then reverted. The existing registry walk (`src/lib/__tests__/customer-data-registry.unit.spec.ts`) names both tables when their entries are removed.
- **Postgres:** `backend/integration-tests/http/portal-build-module.spec.ts`, 25 cases, all passing on the final source. The spec covers:
  - the migration's columns and its three partial unique indexes;
  - the database refusing a second build, version N and key;
  - compare-and-set under six concurrent saves;
  - apply: snapshot, replay, reused key, key precedence after the draft moves on, a stale digest, rebuild leaving version 1 byte-identical, incomplete or missing drafts, and concurrent applies with one key and with several;
  - both backstops, driven by a raw transaction that commits first;
  - the registered instance refusing generated writes (`deletePortalBuilds` included), and showing a build only to its own customer;
  - two customers using one idempotency key and one digest, each getting their own version and answers; each customer's applied version being their own, though another applied the same number first (both found missing by the C0/B1 review, whose mutations M7 and M8 passed the earlier 20);
  - apply leaving `draft.updated_at` alone; a stored draft the vocabulary has partly outgrown being applied without the retired values; a save refused once the customer record carries the deletion's marker;
  - export and erasure.

  Each case was failed, at its own assertion, by one of six mutation runs applied under the shared lock.
- **Existing specs:** `module-schema-drift.spec.ts` (1/1) and `customer-data-registry.spec.ts` (8/8) pass with their known-drift lists unchanged. A mutation that drops `portal_build_version.schema_version` from the migration makes the drift spec name exactly that column, so it does walk this module.

**B2 still has to build:** `shared/portal-context.ts`, `effectiveFeatureKeysForSeller`, the context route, and its specs.

**B3 still has to build:** the build and apply routes and their validators (importing `portalAnswersSchema`), the middleware entries, the two limiters, and the route specs.
