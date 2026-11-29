# FBM Product Strategy: Painkiller, Not a Vitamin

> **2026-11-12 experience decision:** [Unified member portal and character-build plan](FBM_UNIFIED_MEMBER_PORTAL_PLAN.md) is canonical for one signed-in buying/selling/trading/auction experience, a character-creation survey that automatically builds a simple working portal, standard game view, functional equipment with one-time purchases, and reuse of Blackout Coalition and Blackstar. This is implementation direction, not a shipped/deployed claim. Existing pricing, privacy and release gates remain in force.

> **2026-11-03 decision update:** [FBM Resource Exchange Mission and Implementation Charter](FBM_RESOURCE_EXCHANGE_CHARTER.md) is authoritative for FBM's shift to goal-first resource allocation and composable sale, barter, gift, pooled-buy, lending and cooperative tools. Fixed decisions: flat 3% commission after processing-fee deduction; **no subscriptions** (one-time software purchases and transparent at-cost hosted usage); E2EE never paywalled; national/international quest scope; AGPL-3.0 compatibility; Capacitor app wrappers using synced web checkout. **Any monthly plan, subscription entitlement, KARMA-based fee variation, ideological mode or state-only quest rule below is historical and superseded, not approved future pricing or behavior.** Existing code/deployment status has **not** been re-audited by this documentation change. Flag contradictions for audit; do not claim implementation or remove production billing without an approved migration.


**Status:** Canonical product direction  
**Last updated:** 2026-11-12  
**Tracking:** [GitHub issue #912](https://github.com/Blackmarket-coa/free-black-market/issues/912)

## 1. Product thesis

Free Black Market (FBM) should be a **painkiller, not a vitamin**. It must solve immediate, recurring inefficiencies in how people buy, sell, source, ship, finance, and coordinate commerce. A user should recognize a problem with their current way of doing business and find a practical, compelling solution through FBM.

**Core promise:** FBM makes it easier to buy better, sell independently, save money, build businesses, and participate in a community-driven economy—without sacrificing convenience, price, speed, or usability.

The goal is not simply to move transactions from one marketplace to another. FBM should make independent economic participation practical, accessible, and rewarding.

This document defines product direction. It does not assert that every described capability is implemented or production-ready. Use code, tests, operational evidence, and the relevant capability documentation to establish current status.

## Unified member experience — 2026-11-12

Buyer, seller, trader, organizer and transporter are activities of the same member. Character creation asks about real-life goals/resources/preferences, reveals an editable starter configuration and automatically builds the working portal. The result is one online farmers market with a personal base, market, stall, exchanges, Commons and Toolkit; there is no mandatory buy/sell mode switch.

Game view is standard. Functional equipment is native enhancements, plugins, settings kits, modules and portal builds. Use free/owned starter tools and optional earned/one-time purchased upgrades; buying an enhancement neither changes commission nor grants an otherwise unauthorized capability. Keep customer/seller/team records and permissions distinct underneath the shared experience.

Reuse ResourceQuiz, recommendations, playbooks, progression and entitlement/install mechanisms first. Coalition supplies the existing map and community coordination; Blackstar supplies transport operations. Map new requirements to inspected code before selecting OSS. The [implementation plan](FBM_UNIFIED_MEMBER_PORTAL_PLAN.md) defines source evidence, migration issues and acceptance criteria.

## 2. The users and the jobs FBM must do

### Buyers: shop with intelligence

Buyers need to understand what they are buying, who they are buying from, what the purchase really costs, and what meaningful alternatives exist.

FBM should help buyers:

- Understand product origin, maker/manufacturer, materials or ingredients, provenance, product attributes, and available verification.
- Assess seller trust through transparent histories, reviews, fulfillment records, certifications, and product information.
- See seller values, affiliations, and stated political or community alignment through voluntary, clearly sourced disclosures and user-selected filters. Never infer political beliefs or affiliations.
- Understand where money goes: seller proceeds, platform fees, payment processing, shipping, taxes, and any explicitly disclosed community or impact allocation.
- Compare the **full delivered price**, not just the listing price.
- Find low-cost options, faster delivery, local alternatives, and lower-impact options while seeing tradeoffs and ranking criteria.
- Discover healthier or lower-hazard alternatives using substantiated ingredient/material information.
- Share useful product links and coordinate with other buyers for bulk purchases or shared shipping.

### Sellers and organizations: build with independence

FBM should provide the capabilities of an integrated business operating system without forcing sellers to become corporate or surrender ownership, customer relationships, or control.

Help independent businesses, producers, nonprofits, and community organizations:

- Start selling through smooth onboarding and guided setup.
- Operate through modern, approachable tools for products, inventory, orders, customers, fulfillment, and business performance.
- Access customers, creators, collaborators, suppliers, and trade partners.
- Market products through practical plans, campaign tools, competitor intelligence, and creator discovery.
- Sell across channels without losing a coherent view of their business.
- Find B2B sourcing, procurement, wholesale, barter, and trade opportunities.
- Discover appropriate financing and capital-access pathways.
- Learn business strategies in the context of the work they are doing.
- Use workflows designed for nonprofits and community organizations, not only conventional for-profit businesses.
- Keep platform costs and commissions low, predictable, and transparent.

## 3. The problems FBM should remove

### Buyer-side friction

- Opaque money flows and unclear seller incentives.
- Listing prices that hide shipping, taxes, fees, and delivery tradeoffs.
- Cheap goods that become expensive or slow after distant shipping.
- Difficulty finding independent producers, local suppliers, and manufacturers.
- Poor access to trustworthy product information and substantiated health-related attributes.
- Difficulty comparing lower-impact options without vague or misleading claims.
- Lack of practical ways to coordinate bulk purchases and shared demand.

### Seller-side friction

- High commissions, subscriptions, and fragmented business software.
- Difficult onboarding and too many disconnected tools to start or scale.
- Weak customer access, limited marketing support, and difficulty building social proof.
- Expensive shipping and limited logistics options.
- Platform lock-in and dependence on corporate infrastructure.
- B2B tools that process transactions but do little to create durable relationships.
- Limited access to trade, alternative financing, creators, and collaborators.
- Conventional commerce software that poorly serves nonprofits and community groups.

People currently cope by accepting opaque platforms, paying more for distant shipping, delaying or abandoning business ideas, or choosing employment because independent business is too complicated. FBM should make better alternatives easier to act on.

## 4. Core product capabilities

### Buyer intelligence

1. **Competitive Price Index:** compare genuinely comparable products and sellers.
2. **Delivered-cost comparison:** item price, shipping, taxes, fees, delivery estimate, and total.
3. **Decision support:** lowest-cost, fastest-delivery, local, and lower-impact alternatives, with transparent ranking logic.
4. **Product transparency:** provenance, ingredients/materials, certifications, seller verification, and trust signals.
5. **Money-flow transparency:** show how a purchase is divided, using the actual fee and payout rules.
6. **Group purchasing:** buyer-to-buyer coordination, group buys, bulk-buy prompts, and shared shipping opportunities.
7. **Useful discovery:** find local products, producers, suppliers, and alternatives.

### Seller and organization enablement

1. Guided business launch and low-friction onboarding.
2. A coherent operating hub for products, inventory, orders, customers, fulfillment, and performance.
3. Competitive pricing and market intelligence.
4. Marketing plans, campaign assistance, competitor monitoring, and creator discovery.
5. B2B discovery, sourcing, procurement, trade matching, and relationship management.
6. Financing discovery and appropriate capital-access pathways.
7. Multichannel selling and portable customer relationships.
8. Nonprofit and community-organization workflows.
9. Business education and strategies embedded in operational workflows.

## 5. Recurring utility and habit loops

FBM should earn frequent use through recurring utility, not artificial engagement mechanics. The target is the practical frequency of everyday commerce and gig-economy tools such as Amazon, Shopify, Uber Eats, Faire, and Etsy.

1. **Check the market.** Return for orders, shipments, inventory, price changes, supplier updates, business performance, and new opportunities.
2. **Compare before buying.** Make FBM a natural first stop to compare delivered prices, speed, local options, product information, and alternatives.
3. **Share useful finds.** Make product links easy to share with friends, customers, groups, and organizations. Sharing should help recipients make better decisions and may create measurable value for the sharer.
4. **Hunt, gather, and discover.** Make finding products, producers, suppliers, resources, and trade opportunities feel like modern foraging: discovery that leads to useful real-world action.
5. **Build and improve a business.** Give sellers reasons to return for orders, customer activity, insights, marketing opportunities, pricing recommendations, suppliers, and trade/financing leads.

Connect commerce with well-being through tangible feedback: money saved, progress made, successful fulfillment, local connections, useful discoveries, and community participation.

## 6. Product principles

1. **Affirm good decisions.** Recognize measurable benefits; do not use empty praise or manipulative flattery.
2. **Show the full picture.** Disclose costs, money flows, product information, and ranking criteria.
3. **Make better options convenient.** Compare price, quality, speed, health-related attributes, locality, and impact without assuming one dimension always wins.
4. **Reduce complexity.** Make business ownership accessible to people without business or technical expertise.
5. **Connect rather than isolate.** Connect buyers, sellers, producers, nonprofits, creators, investors, and communities.
6. **Reward useful participation.** Prioritize economic and community value over empty engagement.
7. **Preserve independence.** Provide infrastructure without unnecessary lock-in or surrender of ownership and control.
8. **Be evidence-led.** Distinguish verified facts, seller claims, estimates, and unknowns—especially for political alignment, health, and environmental impact.
9. **Build on what exists.** Reuse working modules and shared infrastructure; avoid duplicating domains or creating platform bloat.

## 7. Trust, claims, and transparency rules

- Political values and affiliations must be voluntary disclosures with clear provenance, dates, and user control. Do not infer sensitive beliefs from behavior, purchases, demographics, or associations.
- Do not describe products as “chemical-free.” All material things consist of chemicals. Use specific ingredient/material disclosures, “no added [specified substance]” statements, recognized certifications, and substantiated claims.
- Health-related comparisons must be factual, appropriately qualified, and supported by reliable product data. Do not turn marketplace filters into medical advice.
- Environmental rankings must expose criteria, data source, uncertainty, and tradeoffs. Do not claim “least harmful” without a defined and defensible comparison.
- Distinguish seller-provided information from independently verified information.
- Never fabricate savings, impact, verification, delivery estimates, or product attributes.
- Show the actual money path and fee calculation. Under the current platform fee policy, payment-processing fees are deducted from the sale before the seller share is calculated; the 3% Coalition fee covers basic platform costs. Do not imply that the Coalition fee is an additional fee on top of the agreed calculation. Keep public fee explanations synchronized with the implemented payout breakdown and [docs/ADDON_COMMITMENTS.md](ADDON_COMMITMENTS.md).

## 8. Measurement: outcomes over registrations

Measure repeat utility and user outcomes, not registrations alone.

### Buyer measures

- Buyer activation and repeat purchase.
- Comparisons per active buyer and conversion from comparison to purchase.
- Verified buyer savings and delivered-cost differences.
- Delivery speed and fulfillment reliability.
- Product-information coverage and trust outcomes.
- Shared product links, bulk-buy participation, and group-buy savings.
- Local sourcing and repeat buyer–seller relationships.

### Seller and organization measures

- Seller activation and retention.
- Time to first live listing and time to first sale.
- Repeat revenue, order completion, and fulfillment reliability.
- Platform fees and total operating cost.
- Customer access and marketing outcomes.
- Trade matches and completed exchanges.
- Nonprofit/community organization activation and continued use.

### Platform measures

- Weekly and daily repeat visits tied to useful tasks.
- Repeat utility across buyer and seller workflows.
- Successful discovery-to-transaction journeys.
- Measured savings and community benefit.
- Environmental and health-related indicators only where defensible data exists.

## 9. Implementation sequence

Prioritize the first set of painkillers before attempting the entire economic ecosystem. Sequence is a product priority, not a statement of current implementation status.

### First wave: character build to useful portal

1. Deliver survey → reasoned starter preview → automatically configured unified portal → one real action as a single slice.
2. Keep buying available during progressive seller setup; preserve correct actor/team permissions and existing records.
3. Wire free/owned equipment to real tools before monetizing enhancements; publish explicit one-time pricing and safe reward/install recovery.
4. Reuse Coalition map/coordination and Blackstar transport setup rather than building parallel systems.

The following buyer/seller outcomes are delivered inside that shared experience, not as separate new portals:

1. Full delivered-cost breakdown and transparent price comparison.
2. Product and seller transparency, trust information, and clear claim provenance.
3. Local discovery and shipping comparisons.
4. Smooth seller onboarding and a simple operating dashboard.
5. Product-link sharing and basic buyer-to-buyer coordination.
6. Useful buyer and seller activity summaries.

### Next wave: deeper market intelligence and coordination

- Competitive Price Index at meaningful scale.
- Bulk/group purchasing workflows and shared shipping.
- Better product attribute data and evidence-backed healthier/lower-hazard alternatives.
- Competitor marketing intelligence and creator access.
- B2B sourcing, trade, and financing opportunities.
- Multichannel operations and nonprofit/community workflows.
- More complete money-flow and impact reporting.

### Later ecosystem development

Build broader community economic infrastructure—financing programs, trade networks, shared productive assets, cooperative services, and other community systems—on top of validated buyer and seller utility. Keep regulated or money-moving capabilities behind their existing legal, compliance, and operational gates.

## 10. Relationship to existing plans

This strategy is the product-level north star. It does not replace domain-specific technical plans or compliance decisions.

- [docs/COMMERCE_ROADMAP.md](COMMERCE_ROADMAP.md) remains canonical for verified commerce build priorities and code-reconciled gaps.
- [FEATURE_BUILD_PLAN.md](../FEATURE_BUILD_PLAN.md) remains the operational feature build plan.
- [FBM_UNIFIED_MEMBER_PORTAL_PLAN.md](FBM_UNIFIED_MEMBER_PORTAL_PLAN.md) is canonical for the current experience and delivery sequence.
- [docs/FBM_BUYER_HUB.md](FBM_BUYER_HUB.md) describes demand-side capabilities composed into the unified portal and embeds.
- [docs/CREATOR_COMMERCE_ROADMAP.md](CREATOR_COMMERCE_ROADMAP.md) remains the creator-commerce plan.
- [docs/ADDON_COMMITMENTS.md](ADDON_COMMITMENTS.md) remains authoritative for fee/add-on commitments.
- [docs/POSTURE_A_COMPLIANCE.md](POSTURE_A_COMPLIANCE.md) and recorded legal gates remain mandatory for money-touching work.

When updating a feature plan, map each strategy outcome to existing code, identify what is shipped/partial/missing, and prioritize the smallest user-visible improvement that removes a real pain point. Do not duplicate existing modules or promote a planned feature as shipped.

## North star

**People use FBM because it makes their lives easier, and keep using it because it helps them build stronger communities.**

## Ecosystem business and organization gaps — November 28, 2026

The [shared ten-gap register](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md) records source-backed foundations, proposed scope and completion criteria. This section maps FBM's responsibilities; it does not claim the gaps are implemented or verified in production.

**Primary ownership:** [G01](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g01), [G02](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g02), [G03](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g03), [G05](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g05), [G06](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g06), [G07](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g07), [G08](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g08)

| Gap | Capability | FBM responsibility |
| --- | --- | --- |
| [G01](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g01) | Complete merchant accounting | Primary: extend or integrate merchant accounting over existing financial foundations; keep merchant books consistent with platform settlement. |
| [G02](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g02) | Payroll and employee administration | Primary: employee/time/leave/pay-run workflows through explicitly supported payroll integrations; distinguish wages from seller payouts. |
| [G03](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g03) | Customer relationships and support | Primary: contacts, leads, quotes/orders, follow-ups and support cases; reuse existing customers and permissions. |
| [G04](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g04) | Collaborative office workspace | Support: attach or link explicitly shared office documents to business records; private collaboration belongs in Blackmask. |
| [G05](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g05) | Complete retail point of sale | Primary: complete supported retail/device/offline workflows over one stock source; offline entry is not offline payment authorization. |
| [G06](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g06) | Regional payments and reconciliation | Primary: validate each supported country/provider combination for collection, refund, reconciliation and settlement; candidates are not active integrations. |
| [G07](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g07) | Country-specific business administration | Primary: versioned business country packs; retain existing payment/compliance gates and truthful supported-country limits. |
| [G08](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g08) | Donor, grant, and nonprofit administration | Primary: extend donations, restricted funds, volunteers and impact into donor/grant administration. |
| [G09](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g09) | Offline forms and field data collection | Support: receive approved inventory/aid/fund records from Coalition fieldwork; do not expose raw sensitive submissions. |
| [G10](BMC_ECOSYSTEM_GAPS_AND_APP_OWNERSHIP.md#g10) | Existing-software migration and external connectors | Support: own imported commerce/accounting/customer records and routine message-to-quote/order actions; Forge owns mapping and migration operations. |

Existing Posture A and money-movement gates remain authoritative. Payment/payroll/country-pack targets require their own supported-scope review and verification; this map does not change settlement rules.

Retain one-time enhancement ownership, the established applicable 3% coalition sale-fee direction after processing fees, and the intended self-hosted architecture. Keep existing hosted-storage exceptions and transaction-kind policies explicit; this planning update introduces no new fee or subscription. Close a gap only with an end-to-end workflow and recorded country/device/provider/configuration evidence, not a module name or successful connector request.

## Problem registry and measurable pilots — November 29, 2026

The [192-topic registry](FBM_PROBLEM_REGISTRY_AND_LONG_TERM_GOALS.md) expands chronic problems across food, housing, education, resources, logistics, shared spaces, inequality, institutions, infrastructure, technology/AI, privacy, economic/political systems, climate and ecosystems. Retain near, medium and long horizons even when no solution is known. Highlights identify current strategic alignment, not delivered services.

Use [Blackout Coliseum](https://github.com/Blackmarket-coa/blackout/blob/develop/docs/coliseum/STRATEGY_AND_TOPIC_CATALOG.md) for the cumulative topic, debate, source, experiment and conclusion record. FBM contributes supported exchange, local producer/food access, pooled buying, resource reuse and measurable commerce pilots; link outcomes back with methods and limitations. A disputed government role is a claim to examine, not an automatically assigned cause.

[Creator-income research](https://github.com/Blackmarket-coa/blackout/blob/develop/docs/research/LIVESTREAM_CREATOR_INCOME_AND_RECORDED_VIDEO.md) identifies live and recorded sales, services, workshops and contributor work to test through [the commerce map](BLACKOUT_LIVE_COMMERCE_MAP.md). Preserve processing-fees-first and the applicable flat 3% coalition fee, fixed independently of KARMA. Separate sales, tips, beneficiary fundraising and rewards; this plan creates no new payment permission or fee.
