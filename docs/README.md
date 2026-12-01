# Documentation Index

> **Forge session consolidation (2026-11-27):** [FBM–Forge integration](FORGE_INTEGRATION.md) and [BMC software maps](BMC_SOFTWARE_MAPS.md) record the advanced creation/hosting migration, persistent and contextual app surfaces, competitor-derived backlog placement and delivery boundaries. The complete [Forge product map](https://github.com/Blackmarket-coa/Forge/blob/master/PRODUCT_MAP.md) retains all forty research items.

> **Privacy/security software-map alignment (2026-11-27):** [Composition Layer — privacy/security ownership](COMPOSITION_LAYER.md#privacysecurity-composition-and-technical-ownership-2026-11-27) maps supported FBM handoffs to the consolidated [Blackmask software map](https://github.com/Blackmarket-coa/blackmask/blob/main/docs/black-mask/software-map.md) and advanced [Forge tooling](https://github.com/Blackmarket-coa/Forge/blob/master/SOFTWARE_MAP.md). FBM keeps commerce authority; contextual entry/return, consent, role gates and private-data boundaries are proposed integration requirements, not shipped features.

> **December launch audit (2026-11-21):** [Business baseline and FBM/Forge readiness](FBM_DECEMBER_LAUNCH_READINESS.md) records founder-confirmed economics/community direction, existing mobile and creator-tool reuse, platform build boundaries, verification limits and a prioritized backlog for the December 31 target.

> **Shared game planning (2026-11-21):** [Coalition game and creator commerce](FBM_COALITION_GAME_AND_CREATOR_COMMERCE_PLAN.md) adapts Blackout's original companion/collection/cooperative exploration direction to FBM, including optional AR, creator packs, consent, code-adoption boundaries and verified commerce/delivery acceptance. Accepted planning only; no game or dependencies installed.

> **App plan and source review (2026-11-20):** [FBM iOS/Android app plan](FBM_MOBILE_APP_PLAN.md) records the unified portal, marketplace/map behavior, equipment purchases and staged acceptance. [Mobile implementation inventory](FBM_MOBILE_IMPLEMENTATION_INVENTORY.md) accounts for all 99 local modules/providers, static plugins/add-ons, selected custom workflows and verification limits. This supersedes older mobile-only scope restrictions as product direction, not runtime behavior.

> **2026-11-12 experience decision:** [Unified member portal and character-build plan](FBM_UNIFIED_MEMBER_PORTAL_PLAN.md) is canonical for one signed-in buying/selling/trading/auction experience, a character-creation survey that automatically builds a simple working portal, standard game view, functional equipment with one-time purchases, and reuse of Blackout Coalition and Blackstar. This is implementation direction, not a shipped/deployed claim. Existing pricing, privacy and release gates remain in force.

> **Current implementation review (2026-11-12):** [Cost-reduction and implementation inventory](IMPLEMENTATION_STATUS_AND_COST_REDUCTION.md) records the source/CI audit, unfinished workflows, default-off gates, pricing migration and physical-service dependencies. **Enhancement features are one-time purchases; no subscription.** Runtime/deployment verification remains outstanding.

> **AI-first readiness process:** [Full-platform audit, repair and feature visibility plan](FBM_AI_FIRST_AUDIT_AND_REPAIR_PLAN.md) defines how to verify every journey, finish small repairs, hide and preserve incomplete capabilities, and escalate only necessary human decisions. This plan has **not yet been executed**.

> **MVP scope (2026-11-03):** [FBM Resource Exchange MVP](FBM_RESOURCE_EXCHANGE_MVP.md) defines the first-session journey, four target exchange primitives, regional pilot, privacy and legal gates, release criteria, and metrics. This is a proposed acceptance contract, **not a claim of deployed functionality**.

> **2026-11-03 decision update:** [FBM Resource Exchange Mission and Implementation Charter](FBM_RESOURCE_EXCHANGE_CHARTER.md) is authoritative for FBM's shift to goal-first resource allocation and composable sale, barter, gift, pooled-buy, lending and cooperative tools. Fixed decisions: flat 3% commission after processing-fee deduction; **no subscriptions** (one-time software purchases and transparent at-cost hosted usage); E2EE never paywalled; national/international quest scope; AGPL-3.0 compatibility; Capacitor app wrappers using synced web checkout. **Any monthly plan, subscription entitlement, KARMA-based fee variation, ideological mode or state-only quest rule below is historical and superseded, not approved future pricing or behavior.** Existing code/deployment status has **not** been re-audited by this documentation change. Flag contradictions for audit; do not claim implementation or remove production billing without an approved migration.


This index organizes project docs by purpose. Start with the repo-root
`README.md` for the platform overview and quick start.

## Platform Architecture & Economy

- [FBM_MOBILE_APP_PLAN.md](FBM_MOBILE_APP_PLAN.md) — standalone iOS/Android product requirements, candidate navigation, automatic map changes, operations, one-time equipment and acceptance sequence
- [FBM_COALITION_GAME_AND_CREATOR_COMMERCE_PLAN.md](FBM_COALITION_GAME_AND_CREATOR_COMMERCE_PLAN.md) — shared original-companion game, cooperative exploration, creator prompts/packs, commerce contracts, consent, OSS evaluation and staged verification
- [FBM_MOBILE_IMPLEMENTATION_INVENTORY.md](FBM_MOBILE_IMPLEMENTATION_INVENTORY.md) — complete local module/static registry index, targeted workflow findings, scaffolds and scoped test/CI evidence

- [FBM_UNIFIED_MEMBER_PORTAL_PLAN.md](FBM_UNIFIED_MEMBER_PORTAL_PLAN.md) — canonical unified member experience, character survey → automatic portal, equipment, goods auctions, Coalition/Blackstar reuse, pinned source evidence and ordered acceptance backlog
- `docs/FBM_PRODUCT_STRATEGY.md` — canonical product north star: buyer and seller outcomes, pain points, recurring utility, product principles, trust/claims rules, success measures, and implementation sequence (tracked in GitHub issue #912)

- `docs/COMPOSITION_LAYER.md` — how playbooks, listing-types, hawala ledger,
  Refrain, Threshold, and Blackstar share infrastructure and present distinct
  surfaces
- `docs/MODULE_CATALOG.md` — one-line inventory of every backend module
  (purpose, key routes/jobs, doc links)
- `docs/COMMERCE_ROADMAP.md` — commerce build priority for the B2B/community
  pivot, with the consolidated offering inventory reconciled against the code
  (which "gaps" already have a module, and which gates were retired)
- `docs/CDFI_COOP_ROADMAP.md` — the market-connections cluster (CDFI
  lending, co-op formation, farmers-market compliance, mutual aid, co-op
  delivery, time banking) reconciled against the code and the two sibling
  repos: which items are quest-definition changes, which are wiring, which
  wait on a recorded ruling, and who each is for
- `docs/TRANSMUTATION_STRATEGY.md` — the joint-stock/growth brief (vendors as
  community-funded ventures; deconstruction and salvage; the six growth
  mechanics borrowed from chartered companies) reconciled against the code and
  the two sibling repos. Records two new §8 legal gates, the guards that now
  hold the securities line in code (`FF_INVESTMENT_POOLS_V1`,
  `FBM_SECURITIES_GATE_CLEARED`), and the live copy promises found on the way
- `docs/PLAYBOOK_SYSTEM.md` — the vendor playbooks, mapping from legacy
  vendor-type, 3-question picker decision tree
- `docs/LISTING_TYPES.md` — v1 listing-type ship list, v2/v3 deferrals,
  workflow validation
- `docs/ASSET_GRAPH.md` — declarative asset/manifest intake layer (declare
  assets → match manifests → project instances → settlement records)
- `docs/manifests/` — reference asset-graph manifests (yard-scrap nursery,
  tool library, repair café, childcare co-op, creator bounty pool, courier
  collective)
- `docs/VENDOR_QUEST_ENGINE.md` — vendor quest/gamification engine
- `docs/PHASE_0_FOUNDATIONS.md`
- `docs/contracts/phase0/domain-contracts.schema.json`

## Compliance & Money Movement

- `docs/POSTURE_A_COMPLIANCE.md` — FinCEN payment-facilitator frame; the
  lines that cannot be crossed under v1. Required reading before touching
  money-moving code.
- `docs/ADDON_COMMITMENTS.md` — legacy implemented fixed-window add-on behavior and
  commission history; the one-time enhancement target and required ownership
  migration are defined by the current charter and app plan
- `docs/FISCAL_SPONSOR_DECISION.md` — fiscal sponsor evaluation and the open
  items before donation disbursement goes live
- `docs/runbooks/STELLAR_USDC_BRIDGE.md` — Stellar/USDC treasury operations

## Design & Behavioral System

- `docs/BMC_UNIFIED_DESIGN_BEHAVIORAL_SPEC.md` — the canonical, research-grounded
  spec for the unified FBM × Blackout experience (XP/reputation, onboarding,
  solarpunk visuals, calm audio, cooperative gamification). Maps the brief to
  repo evidence (Present/Partial/Missing) and indexes the remaining gaps.
- `docs/SOLARPUNK_MMORPG_BLUEPRINT.md` — progression/stance/region/leveling model.
- `docs/BLACKOUT_EXPERIENCE_LAYER.md` — shipped earcons/bloom/onboarding + XP economy.

## Architecture Decision Records

- `docs/adr/ADR-0001-event-driven-sync.md`
- `docs/adr/ADR-0002-idempotency-and-consistency-windows.md`
- `docs/adr/ADR-0003-xp-demurrage-and-soulbound-semantics.md`
- `docs/adr/ADR-0004-cooperative-gamification-and-opt-in-leaderboards.md`

## Integrations & External Contracts

- `docs/integrations/fbm-connect.md` — the `connect.js` embed (Mode 1
  Connect, Mode 2 Launch) for vendor sites. It does not work from vendor origins yet (see its §1
  known gaps), and Mode 2 Launch returns `501` until its provisioning env is
  configured. The wellness and creator portals only show a vendor their
  embed snippet.
- `docs/integrations/n8n/README.md` — n8n automation integration
- `docs/contracts/marketplace-layer.md` — BMC marketplace-layer API contracts
  (entitlements, affiliate attribution, group commerce, plugin/theme listings,
  Blackout / Blackstar integration endpoints)
- `docs/contracts/blackout-integration.md` — Blackout (Matrix) integration
  contract

## AI (Hermes) Orchestration

- `services/ai-orchestrator/README.md` (repo path) — service overview
- `docs/AI_INTEGRATION_CLOSURE_CHECKLIST.md`
- `docs/operations/AI_SECURITY_WORKFLOW.md` — AI-driven security/dependency
  update workflow for the maintained forks
- `docs/work-orders/` — Hermes prompt, validation, wiring, and vendor-runtime
  integration work orders

## Planning & Strategy

- `docs/FBM_PRODUCT_STRATEGY.md` — product-level north star; use it to prioritize user value while keeping technical roadmaps and compliance gates authoritative for their own scope

- `docs/REPO_CONSOLIDATION_REVIEW.md` — canonical 2026-08-28 seven-repo
  consolidation review: audit verdicts, decisions (ledger, identity,
  logistics, registry, reputation, geospatial), Blnk harvest list, and
  the ordered roadmap; supersedes conflicting orderings elsewhere
- `FEATURE_BUILD_PLAN.md` (repo root)
- `ROADMAP.md` (repo root)
- `docs/CREATOR_COMMERCE_ROADMAP.md`
- `docs/COLLECTIVE_BUYS_MICRO_INVESTMENT_SPEC.md` — collective-campaign /
  micro-investment spec
- `docs/PRODUCT_LISTING_UNIFICATION_PLAN.md`
- `docs/VENDOR_PORTAL_IMPROVEMENT_PLAN.md`
- `docs/VENDOR_PORTAL_PROJECT_TRACKER.md`
- `docs/WEBSITE_POSITIONING_ALIGNMENT_PLAN.md`
- `docs/ENV_CONFIGURATION.md` — environment variable reference and validation

## Vendor Hype Operations Prediction (suite)

Start with the whitepaper; the rest are phase-specific deep dives.

- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_WHITEPAPER.md` — entry point
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_IMPLEMENTATION_PLAN.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_BACKEND_ARCHITECTURE.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_FRONTEND_UX_ARCHITECTURE.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_ALLOCATION_ENGINE_DESIGN.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_SETTLEMENT_WORKFLOWS.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_COMPLIANCE_POLICY_MATRIX.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_PHASE_A_B_PRODUCT_SPEC.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_GROWTH_LAUNCH_PLAN_PHASE_A_B.md`
- `docs/VENDOR_HYPE_OPERATIONS_PREDICTION_RELEASE_VALIDATION_PLAN_PHASE_A_B.md`
- `docs/VENDOR_HYPE_ORACLE_KEY_ROTATION_SOP.md`
- `docs/vendor-hype-prediction-operations-runbook.md`

## Operations & Runbooks

- `docs/PRODUCTION_READINESS.md` — production readiness index
- `docs/GO_LIVE_CHECKLIST.md`
- `docs/HEALTHCHECKS.md`
- `docs/OBSERVABILITY.md` and `docs/observability/PHASE1_SLO_DASHBOARDS.md`
- `docs/AGGRESSIVE_OPERATIONS_GUIDE.md` — ecosystem-wide operations posture
  (fork maintenance, substrate layers)
- `docs/runbooks/` — deployment (`DEPLOYMENT.md`, `FEDORA_DEPLOYMENT.md`,
  `FBM_MIGRATION_TO_PRIMARY_SERVER.md`), release (`RELEASE.md`),
  backup/restore (`BACKUP_RESTORE.md`), disaster recovery (`DR.md`),
  incident response (`INCIDENT_RESPONSE.md`, `ON_CALL.md`,
  `POSTMORTEM_TEMPLATE.md`), plus `SECRETS_MANAGER_MIGRATION.md`,
  `MXID_VENDOR_BACKFILL.md`, `STELLAR_USDC_BRIDGE.md`,
  `STOREFRONT_CAPACITOR_EMBED.md`
- `docs/operations/` — `UPSTREAM_ADVISORIES.md` (security advisory feed),
  `AI_SECURITY_WORKFLOW.md`, `SPOF_MAP.md`, `BUS_FACTOR_DRILL_CADENCE.md`,
  `CO_MAINTAINER_ONBOARDING.md`
- `docs/VENDOR_PILOT_SUPPORT_RUNBOOK.md`
- `docs/blackout_centralized_build_work_order.md` and
  `docs/blackout_release_path_audit.md` — release blackout-window process
  (distinct from the external "Blackout Community" tester platform)

## Delivery Tracking & QA

- `docs/COMPLETION_TRACKER.md`
- `docs/AUDIT_DEBT.md` — deferred audit backlog
- `docs/RELEASE_NOTES.md`
- `docs/RELEASE_VALIDATION_PLAYBOOK.md`
- `docs/QA_WORK_TRACKER.md`
- `docs/QA_REMEDIATION_PLAN.md`
- `docs/qa-release-readiness-evidence-2026-02-13.md`
- `docs/qa-production-readiness-check-2026-05-13.md`

## Testing Program

- `docs/testing/README.md` — testing program index (see repo-root
  `TESTING.md` for tester onboarding)
- `docs/testing/manual-test-plan-storefront.md`
- `docs/testing/manual-test-plan-vendor-panel.md`
- `docs/testing/manual-test-plan-admin-panel.md`
- `docs/testing/production-readiness-checklist.md`
- `docs/testing/security-bounty-scope.md`

## Surface Audits

- `docs/TRUST_LANDSCAPE_AUDIT.md` — the 2026 marketplace-trust competitive
  analysis checked claim-by-claim against the codebase, plus the staged plan
  for the gaps it found (and the three it missed)
- `docs/ADMIN_PRODUCTS_DISPLAY_REVIEW.md`
- `docs/VENDOR_PANEL_PRODUCTS_DISPLAY_REVIEW.md`
- `docs/STOREFRONT_PRODUCTS_DISPLAY_REVIEW.md`
- `docs/vendor-panel-workflow-audit.md`
- `docs/vendor-portal-links-pages-audit.md`

## Domain Analysis

- `docs/VENDOR_FEATURE_MATRIX.md` — implemented-capability evidence matrix
- `docs/VENDOR_FEATURE_MATRIX_WORKPLAN.md`
- `docs/VENDOR_EXTENSION_DEFINITION_OF_DONE.md`
- `docs/VENDOR_INVENTORY_MANAGEMENT_ANALYSIS.md`
- `docs/VENDOR_INVENTORY_ROUTE_CONTRACT.md`

## Governance & Process

- `docs/GOVERNANCE.md` — maintainer governance (roles, decision process, PR
  and release gating)
- `docs/MEMBER_GOVERNANCE.md` — how members decide things: garden/project
  proposals and voting, cooperative self-declaration, patronage, and an
  explicit account of what platform-level governance does *not* do yet
- `docs/MAINTAINER_TRIAGE_SOP.md`
- `docs/PROJECT_OPERATING_SYSTEM.md` — project board, cadence, KPIs
- `CONTRIBUTING.md` (repo root)
- `CODE_OF_CONDUCT.md` (repo root)

## Quickstart by Surface

- Backend: `backend/README.md` and module/workflow code under `backend/src`.
- Admin Panel: `admin-panel/README.md` and application sources.
- Vendor Panel: `vendor-panel/README.md` and application sources.
- Storefront: `storefront/README.md` and application sources.
- Vertical portals (nursery, wellness, botanical, creator): `nursery-portal/`,
  `wellness-portal/`, `botanical-portal/`, `creator-portal/` — vendor
  back-office dashboards (dev only, mock data by default, not deployed) that
  share the backend above plus the `packages/bmc-portal-kit` and
  `packages/bmc-ui` workspace packages.
- AI orchestrator: `services/ai-orchestrator/` — Hermes system prompt,
  tool-call schema validator and destructive-action confirmation checker,
  with tests (no LangGraph dependency, no model calls, not deployed).
- End-to-end tests: `e2e/README.md`.
- Repository overview and full layout: `README.md` (repo root).

## Ecosystem gap register — November 28, 2026

- [BMC ecosystem gaps and app ownership](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md) — all ten gaps, existing foundations, primary/supporting apps, proposed entry points, completion criteria and delivery order.
- [FBM responsibility map](FBM_PRODUCT_STRATEGY.md#ecosystem-business-and-organization-gaps--november-28-2026) — primary ownership of G01, G02, G03, G05, G06, G07, G08 plus explicit cross-app boundaries.

The register is a planning snapshot. It does not promote partial or proposed capabilities to deployed or verified status.

## Long-term problems and Coliseum integration — November 29, 2026

- [FBM problem registry and long-term goals](FBM_PROBLEM_REGISTRY_AND_LONG_TERM_GOALS.md): 192 topics in 48 families, strategic alignment highlights, horizons and evidence-based attribution.
- [Blackout Coliseum strategy](https://github.com/Blackmarket-coa/blackout/blob/develop/docs/coliseum/STRATEGY_AND_TOPIC_CATALOG.md): debate/evidence records, Armory, official source intake, topic watching and experiments.
- [Global livestream and recorded-video research](https://github.com/Blackmarket-coa/blackout/blob/develop/docs/research/LIVESTREAM_CREATOR_INCOME_AND_RECORDED_VIDEO.md): income mechanisms, experience gaps and pilots.
- [FBM live and recorded commerce map](BLACKOUT_LIVE_COMMERCE_MAP.md): transaction, offer validity, delivery and integration requirements.
