import { createLogger } from "../shared/logger"
const log = createLogger("api/middlewares")
import {
  defineMiddlewares,
  authenticate,
  validateAndTransformQuery,
  validateAndTransformBody,
} from "@medusajs/framework/http";
import type {
  MedusaRequest,
  MedusaResponse,
  MedusaNextFunction,
} from "@medusajs/framework/http";
import { parseCorsOrigins } from "@medusajs/framework/utils";
import cors from "cors";
import { z } from "zod";
import {
  authRateLimiter,
  authSessionRateLimiter,
  bugReportAnonymousRateLimiter,
  bugReportAuthRateLimiter,
  embedIpRateLimiter,
  embedKeyRateLimiter,
  publicCatalogRateLimiter,
  standardRateLimiter,
  storeCustomerAccountRateLimiter,
  storeCustomerDataRightsRateLimiter,
  storeDeliveryProofRateLimiter,
  storeReportRateLimiter,
  strictAuthRateLimiter,
  supplierWebhookRateLimiter,
  trustProxyMiddleware,
  vendorProductionRecipesRateLimiter,
  vendorRegistrationRateLimiter,
  wholesaleApplicationRateLimiter,
} from "../shared/rate-limiter";
import { preventPasswordReuseMiddleware } from "./middlewares/password-history";
import { servePublishingKeys } from "./middlewares/publishing-keys";
import { refuseServerOwnedCustomerMetadata } from "./middlewares/server-owned-customer-metadata";
import { refuseUnfinishedCartCompletion } from "./middlewares/cart-completion-finished";
import { refuseGuardedCartCompletion } from "./middlewares/cart-completion-guards";
import { cartPaymentMiddlewareRoutes } from "./middlewares/cart-payment-refresh";
import { paymentWebhookMiddlewareRoutes } from "./middlewares/payment-webhook-filter";
import { manualPaymentSessionMiddlewareRoutes } from "./middlewares/manual-payment-session-guard";
import { exceptCommunityReads } from "./middlewares/community-write-gate";
import { refuseCoreStoreReturnCreate } from "./middlewares/refuse-core-store-return";
import { refuseDeliveryWorkflowRun } from "./middlewares/refuse-delivery-workflow-run";
import { refuseTakenEmailRegistration } from "./middlewares/refuse-taken-email-registration";
import {
  refuseSharedPaymentOrderCancel,
  refuseSharedPaymentWorkflowRun,
} from "./middlewares/shared-payment-order-cancel";
import { ensureSellerContext } from "./vendor/_middlewares";
// Nested middleware route sets. Medusa's MiddlewareFileLoader reads ONLY this
// file (it checks `<api dir>/middlewares.ts` and does not recurse), so a nested
// `middlewares.ts` is never loaded. Each surface keeps its declarations beside
// its routes in `_middlewares.ts` and they are spread into `routes` below.
// `__tests__/nested-middlewares.unit.spec.ts` fails on a nested file this one
// does not import and spread.
import { deliveryMiddlewareRoutes } from "./deliveries/[id]/_middlewares";
import { storeCollectiveMiddlewareRoutes } from "./store/collective/_middlewares";
import { storeHawalaMiddlewareRoutes } from "./store/hawala/_middlewares";
import { storePortalMiddlewareRoutes } from "./store/portal/_middlewares";
import { mutualAidMiddlewareRoutes } from "./store/mutual-aid/_middlewares";
import { storePublicFieldsMiddlewares } from "./middlewares/store-public-fields";
import { vendorHawalaMiddlewareRoutes } from "./vendor/hawala/_middlewares";
import { vendorWellnessMiddlewareRoutes } from "./vendor/wellness/_middlewares";
import { vendorInventoryOwnershipMiddlewareRoutes } from "./vendor/inventory-items/_middlewares";
import { vendorStockLocationOwnershipMiddlewareRoutes } from "./vendor/stock-locations/_middlewares";
import { vendorReservationOwnershipMiddlewareRoutes } from "./vendor/reservations/_middlewares";
import { requireSellerContextV1 } from "./middlewares/seller-context-v1";
import { barePrefixAuthMiddlewareRoutes } from "./middlewares/bare-prefix-auth";
import { CreateVenueSchema } from "./admin/venues/route";
import { CreateTicketProductSchema } from "./admin/ticket-products/route";
import { GetTicketProductSeatsSchema } from "./store/ticket-products/[id]/seats/route";
import { requireFeatureFlagMiddleware } from "../shared/runtime-module-gates";
import { requirePlanFeature } from "./middlewares/require-plan-feature";
import { enforceListingTypeAllowed } from "../shared/listing-type-guard";
import { refuseOtherStoresVariantItems } from "../shared/vendor-product-body";
import { enforceSameOriginForCookieAuth } from "../shared/csrf-guard";
import { sanitizedErrorHandler } from "../shared/error-sanitizer";
import { attachStorefrontContext, requireStorefrontContext } from "./middlewares/tenancy-context";
import {
  embedCorsMiddleware,
  requireEmbedKey,
  optionalEmbedKey,
} from "./middlewares/embed-key";
import { installConnectStoreCorsHook } from "./middlewares/connect-cors";
import { foodNetworkOwnerReadAuthMatchers } from "./middlewares/food-network-owner-read-auth";
import {
  inventoryLedgerEventSchema,
  pickPackBatchSchema,
  weightPriceRuleSchema,
} from "../shared/phase0-contracts";

// connect.js on vendor sites: Medusa's /store CORS and publishable-key check
// run before every middleware in this file, so the connect.js gate has to be
// installed on the framework itself — at import time, before ApiLoader.load()
// registers those middlewares. See middlewares/connect-cors.ts.
installConnectStoreCorsHook();

// Basic email validation regex
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Allow vendor profile updates to include extension settings fields.
 *
 * We intentionally use `.passthrough()` so existing seller update fields
 * keep working while accepting custom keys like `enabled_extensions`.
 */
const PostVendorSellersMeBodySchema = z
  .object({
    enabled_extensions: z.array(z.string()).nullable().optional(),
    metadata: z.record(z.string(), z.any()).optional(),
  })
  .passthrough();

const PostVendorSellerExtensionsBodySchema = z.object({
  enabled_extensions: z.array(z.string()).nullable(),
});

/**
 * "My Website" (Connect mode) — save the bare hostnames the vendor embeds the
 * Connect SDK on. We normalize/validate hostnames in the route handler; here we
 * just enforce the array-of-strings shape.
 */
const PostVendorWebsiteBodySchema = z.object({
  connect_domains: z.array(z.string()).max(50).nullable().optional(),
});

/**
 * "My Website" (Launch mode) — provision a standardized FBM-hosted site.
 * The subdomain is optional; when omitted the vendor handle is used.
 */
const PostVendorWebsiteLaunchBodySchema = z.object({
  subdomain: z
    .string()
    .regex(/^[a-z0-9-]{2,63}$/i, "subdomain must be 2-63 chars: a-z, 0-9, -")
    .optional(),
});

const PostVendorHermesRuntimeBodySchema = z.object({
  tool_call: z.object({
    action: z.string().min(1),
    parameters: z.record(z.string(), z.unknown()),
  }),
  confirmation: z
    .object({
      explicitIntentInCurrentThread: z.boolean().optional(),
      impactSummarized: z.boolean().optional(),
      explicitConfirmationTurn: z.boolean().optional(),
      scopeChangedAfterConfirmation: z.boolean().optional(),
      reconfirmedAfterScopeChange: z.boolean().optional(),
    })
    .optional(),
});

/**
 * Middleware: Normalize and Validate Email
 *
 * Ensures email signups and logins are case-insensitive by normalizing
 * the email field to lowercase before processing. Also validates email format.
 */
async function normalizeEmailMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  if (req.body && typeof req.body === "object") {
    const body = req.body as Record<string, unknown>;

    // Normalize and validate email field
    if (body.email && typeof body.email === "string") {
      const normalizedEmail = body.email.toLowerCase().trim();

      // Validate email format
      if (!EMAIL_REGEX.test(normalizedEmail)) {
        return res.status(400).json({
          message: "Invalid email format",
          type: "invalid_data",
        });
      }

      body.email = normalizedEmail;
    }

    // Also handle identifier field (used in password reset)
    if (body.identifier && typeof body.identifier === "string") {
      body.identifier = body.identifier.toLowerCase().trim();
    }
  }

  next();
}

/**
 * Middleware: Validate password field type
 *
 * Ensures password is a string when provided to auth endpoints.
 */
async function validatePasswordMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  if (req.body && typeof req.body === "object") {
    const body = req.body as Record<string, unknown>;

    if (body.password !== undefined && typeof body.password !== "string") {
      return res.status(400).json({
        message: "Password should be a string",
        type: "invalid_data",
      });
    }
  }

  next();
}

/**
 * Middleware: Strip unsupported 'q' query parameter
 *
 * Some MercurJS/Medusa endpoints don't support the 'q' search parameter.
 * The admin panel's global search sends 'q' to many endpoints, causing
 * "Unrecognized fields: 'q'" validation errors or "Trying to query by not
 * existing property LinkModel.q" database errors. This middleware strips
 * the 'q' parameter from routes that don't support it.
 */
async function _stripQueryParamMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  // Strip 'q' from query params if present
  if (req.query && typeof req.query === "object" && "q" in req.query) {
    delete (req.query as Record<string, unknown>).q;
  }
  next();
}

/**
 * Routes that support the 'q' search parameter.
 * All other routes should have 'q' stripped to prevent validation errors.
 */
const routesSupportingSearch = new Set([
  // Medusa core admin routes that support search
  "/admin/products",
  "/admin/orders",
  "/admin/customers",
  "/admin/draft-orders",
  "/admin/users",
  "/admin/gift-cards",
  "/admin/discounts",
  "/admin/promotions",
  "/admin/return-reasons",
  // MercurJS vendor routes that support search
  "/vendor/products",
  "/vendor/orders",
  // Store routes that support search
  "/store/products",
  "/store/collections",
]);

/**
 * Check if a route path supports the 'q' search parameter
 */
function routeSupportsSearch(path: string): boolean {
  // Normalize path
  const normalizedPath = path.split("?")[0].replace(/\/$/, "");

  // Check exact matches and prefix matches
  for (const route of routesSupportingSearch) {
    if (normalizedPath === route || normalizedPath.startsWith(route + "/")) {
      return true;
    }
  }
  return false;
}

/**
 * Global middleware to strip 'q' from admin routes that don't support search.
 * This is more comprehensive than listing individual routes.
 */
async function stripQueryParamForAdminMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  // Only process GET requests
  if (req.method !== "GET") {
    return next();
  }

  // Only process if 'q' is present
  if (!req.query || typeof req.query !== "object" || !("q" in req.query)) {
    return next();
  }

  // Check if this route supports search
  if (!routeSupportsSearch(req.path)) {
    delete (req.query as Record<string, unknown>).q;
  }

  next();
}

// Product feed query validation schema
const productFeedQuerySchema = z.object({
  currency_code: z.string().length(3).optional().default("usd"),
  country_code: z.string().min(2).max(3).optional().default("us"),
});

// Rental configuration body schema
const PostRentalConfigBodySchema = z.object({
  min_rental_days: z.number().optional(),
  max_rental_days: z.number().nullable().optional(),
  status: z.enum(["active", "inactive"]).optional(),
});

// Rental status body schema
const PostRentalStatusBodySchema = z.object({
  status: z.enum(["active", "returned", "cancelled"]),
});

// Rental availability query schema
const GetRentalAvailabilitySchema = z.object({
  variant_id: z.string(),
  start_date: z.string().refine((val) => !isNaN(Date.parse(val)), {
    message: "start_date must be a valid date string (YYYY-MM-DD)",
  }),
  end_date: z
    .string()
    .optional()
    .refine((val) => val === undefined || !isNaN(Date.parse(val)), {
      message: "end_date must be a valid date string (YYYY-MM-DD)",
    }),
  currency_code: z.string().optional(),
});

// Cart rental items body schema
const PostCartItemsRentalsBody = z.object({
  variant_id: z.string(),
  quantity: z.number(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const PostInventorySyncEventBody = inventoryLedgerEventSchema;
const PostWeightPricingRuleBody = weightPriceRuleSchema;
const PostPickPackBatchBody = pickPackBatchSchema;

/**
 * Build CORS origins string from environment variables
 * Combines VENDOR_CORS, STORE_CORS, AUTH_CORS, ADMIN_CORS, and VENDOR_PANEL_URL
 */
function getVendorCorsOrigins(): string {
  const origins = new Set<string>();

  // Add origins from all CORS environment variables
  const envVars = ["VENDOR_CORS", "STORE_CORS", "AUTH_CORS", "ADMIN_CORS"];
  for (const envVar of envVars) {
    const value = process.env[envVar] || "";
    value
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean)
      .forEach((o) => origins.add(o));
  }

  // Add vendor panel URL
  if (process.env.VENDOR_PANEL_URL?.trim()) {
    origins.add(process.env.VENDOR_PANEL_URL.trim());
  }

  // Production origins should be configured via VENDOR_CORS, STORE_CORS,
  // ADMIN_CORS, and AUTH_CORS environment variables rather than hardcoded.

  return Array.from(origins).join(",");
}

/**
 * Vendor CORS Middleware
 * Uses the official cors package with parseCorsOrigins for proper CORS handling
 * This handles preflight OPTIONS requests correctly
 */
function vendorCorsMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  const _origin = req.headers.origin || "";

  // Get CORS origins
  const corsOrigins = getVendorCorsOrigins();

  // Custom origin function to also allow Railway preview deployments
  const customOriginHandler = (
    reqOrigin: string | undefined,
    callback: (err: Error | null, origin?: boolean | string) => void,
  ) => {
    if (!reqOrigin) {
      // Allow requests with no origin (like mobile apps or curl)
      callback(null, true);
      return;
    }

    // Parse configured origins
    const allowedOrigins = parseCorsOrigins(corsOrigins);

    // Check if origin is in the allowed list
    if (
      allowedOrigins.includes(reqOrigin) ||
      allowedOrigins.includes(reqOrigin.replace(/\/$/, ""))
    ) {
      callback(null, true);
      return;
    }

    // Check for known subdomains only (not wildcard)
    try {
      const originUrl = new URL(reqOrigin);
      const hostname = originUrl.hostname.toLowerCase();
      const allowedSubdomains = [
        "vendor.freeblackmarket.com",
        "admin.freeblackmarket.com",
        "freeblackmarket.com",
        "api.freeblackmarket.com",
      ];

      if (allowedSubdomains.includes(hostname)) {
        callback(null, true);
        return;
      }

      // Allow Railway preview deployments in non-production only
      if (
        process.env.NODE_ENV !== "production" &&
        hostname.endsWith(".up.railway.app")
      ) {
        callback(null, true);
        return;
      }
    } catch (_e) {
      // Invalid URL, continue to rejection
    }

    log.warn(`[VENDOR CORS] Origin not allowed: ${reqOrigin}`);
    callback(null, false);
  };

  // Apply the cors middleware
  return cors({
    origin: customOriginHandler,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Publishable-API-Key",
      "x-publishable-api-key",
      "X-Medusa-Access-Token",
      "Cookie",
    ],
    maxAge: 86400,
  })(req, res, next);
}

/**
 * Admin CORS Middleware
 * Handles CORS for custom /admin/* routes that aren't handled by Medusa core
 */
function adminCorsMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  const _origin = req.headers.origin || "";

  // Custom origin function to allow admin dashboards and Railway
  const customOriginHandler = (
    reqOrigin: string | undefined,
    callback: (err: Error | null, origin?: boolean | string) => void,
  ) => {
    if (!reqOrigin) {
      callback(null, true);
      return;
    }

    // Check ADMIN_CORS env var (production origins should be set here)
    const envAdminCors = process.env.ADMIN_CORS || "";
    const envOrigins = envAdminCors
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (envOrigins.includes(reqOrigin)) {
      callback(null, true);
      return;
    }

    // Check for known subdomains only (not wildcard)
    try {
      const originUrl = new URL(reqOrigin);
      const hostname = originUrl.hostname.toLowerCase();
      const allowedSubdomains = [
        "admin.freeblackmarket.com",
        "freeblackmarket.com",
      ];

      if (allowedSubdomains.includes(hostname)) {
        callback(null, true);
        return;
      }

      // Allow Railway preview deployments in non-production only
      if (
        process.env.NODE_ENV !== "production" &&
        hostname.endsWith(".up.railway.app")
      ) {
        callback(null, true);
        return;
      }
    } catch (_e) {
      // Invalid URL
    }

    callback(null, false);
  };

  return cors({
    origin: customOriginHandler,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Publishable-API-Key",
      "x-publishable-api-key",
      "X-Medusa-Access-Token",
      "Cookie",
    ],
    maxAge: 86400,
  })(req, res, next);
}

/**
 * Public Store CORS Middleware
 *
 * The FBM Store API (`/store/vendors` and `/store/vendors/:handle`) is the
 * public, website-agnostic contract that any third-party site embeds via the
 * Connect SDK (connect.js). Those sites have arbitrary origins that will never
 * appear in STORE_CORS, so we reflect the request origin and keep the endpoints
 * open + read-only (no credentials, so there is no `*`-with-credentials hazard).
 * The `cors` package also answers preflight OPTIONS for us.
 */
function publicStoreCorsMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  return cors({
    origin: true, // reflect any origin — public read-only catalog
    credentials: false,
    methods: ["GET", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "X-Publishable-API-Key",
      "x-publishable-api-key",
    ],
    maxAge: 86400,
  })(req, res, next);
}

/**
 * Security Headers Middleware
 * Applies security headers to all routes
 */
async function securityHeadersMiddleware(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction,
) {
  const isVendorRoute = req.path?.startsWith("/vendor") || false;
  const isProduction = process.env.NODE_ENV === "production";

  // Relaxed CSP for vendor routes (allow unsafe-eval for development tools)
  if (isVendorRoute) {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; font-src 'self' https: data:; connect-src 'self' https: wss:; frame-src 'self' https:; object-src 'none'",
    );
  } else {
    // Standard strict CSP for other routes
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; font-src 'self' https: data:; connect-src 'self' https://api.stripe.com https://*.algolia.net https://*.algolianet.com wss:; frame-src 'self' https://js.stripe.com https://hooks.stripe.com; object-src 'none'; upgrade-insecure-requests",
    );
  }

  // HSTS (only in production)
  if (isProduction) {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains; preload",
    );
  }

  // Other security headers
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(self)",
  );
  res.setHeader("X-DNS-Prefetch-Control", "off");

  // Disable caching for admin/vendor routes
  if (req.path?.startsWith("/admin") || isVendorRoute) {
    res.setHeader(
      "Cache-Control",
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
  }

  next();
}

// ============================================================
// SEC-2/3: community & food-network write lock-down.
// These routes live under /store, where Medusa lets unauthenticated requests
// through by default (it just leaves req.auth_context unset) — so without an
// explicit matcher an anonymous caller can create/update/delete gardens,
// producers, couriers, proposals, votes, harvests, deliveries, etc.
//
// Require ANY logged-in account (customer / seller / driver) on the WRITE
// verbs only. Allowing all three real actor types — rather than just
// "customer" — is deliberate: several of these resources are legitimately
// managed by sellers (producers/kitchens) or drivers (couriers/deliveries),
// so a customer-only gate would break those flows while a multi-actor gate
// still blocks anonymous, which is the actual hole. The public GET catalog
// (browsing gardens/producers/…) stays open. Handler-level hardening so an
// authenticated account can't pass someone else's owner id in the body is a
// tracked follow-up; this closes the anonymous-write hole.
// ============================================================
const COMMUNITY_WRITE_ACTORS = ["customer", "seller", "driver"]
const COMMUNITY_WRITE_VERBS: ("POST" | "PUT" | "PATCH" | "DELETE")[] = [
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]
const COMMUNITY_WRITE_PREFIXES = [
  "/store/gardens",
  "/store/food-producers",
  "/store/couriers",
  "/store/kitchens",
  "/store/proposals",
  "/store/harvests",
  "/store/seasons",
  "/store/food-trades",
  "/store/food-deliveries",
  "/store/food-donations",
  "/store/deliveries",
  "/store/delivery-zones",
  "/store/delivery-batches",
  "/store/work-parties",
  "/store/volunteer-logs",
  "/store/vendor-hype/markets",
]
// A read sent as POST under one of these prefixes is not a write and does not
// need a login: `COMMUNITY_WRITE_GATE_EXEMPT_READS` names each by method and
// whole path (today only the storefront's delivery eligibility check, `POST
// /store/delivery-zones/check`, which guests call while choosing delivery).
// Every other write under the prefixes is gated as before.
const communityWriteGate = () =>
  exceptCommunityReads(authenticate(COMMUNITY_WRITE_ACTORS, ["bearer", "session"]))
const communityWriteAuthMatchers = COMMUNITY_WRITE_PREFIXES.flatMap((prefix) => [
  {
    matcher: prefix,
    method: COMMUNITY_WRITE_VERBS,
    middlewares: [communityWriteGate()],
  },
  {
    matcher: `${prefix}/**`,
    method: COMMUNITY_WRITE_VERBS,
    middlewares: [communityWriteGate()],
  },
])

export default defineMiddlewares({
  routes: [
    ...communityWriteAuthMatchers,
    ...barePrefixAuthMiddlewareRoutes,
    ...foodNetworkOwnerReadAuthMatchers(COMMUNITY_WRITE_ACTORS),
    // ============================================================
    // GLOBAL: Strip 'q' parameter from all admin routes
    // ============================================================
    // The admin panel's global search sends 'q' to ALL endpoints, but most
    // don't support it, causing "Unrecognized fields: 'q'" validation errors
    // or "Trying to query by not existing property LinkModel.q" database errors.
    // This middleware uses a whitelist approach: only routes explicitly listed
    // as supporting search will receive the 'q' parameter.
    {
      matcher: "/admin/**",
      method: "GET",
      middlewares: [stripQueryParamForAdminMiddleware],
    },
    // Also strip from vendor routes that might receive search queries
    {
      matcher: "/vendor/**",
      method: "GET",
      middlewares: [stripQueryParamForAdminMiddleware],
    },
    // Also strip from store routes that might receive unexpected 'q' params
    {
      matcher: "/store/**",
      method: "GET",
      middlewares: [stripQueryParamForAdminMiddleware],
    },
    // ============================================================
    // FBM Store API — public, website-agnostic vendor catalog
    // ============================================================
    // Open read-only CORS so any third-party site can embed the Connect SDK.
    // Rate-limited per visitor IP (the SDK runs client-side) so a single
    // scraper can't hammer the unauthenticated catalog; aggregate embed traffic
    // is absorbed by the response Cache-Control headers (set in the handler).
    {
      matcher: "/store/vendors",
      middlewares: [
        trustProxyMiddleware,
        publicStoreCorsMiddleware,
        publicCatalogRateLimiter,
      ],
    },
    {
      // Plates pilot, Phase 6: home-kitchen disclosures for up to 50 products
      // at a time (allergens per product, what each seller published, and
      // the reviewed rule text for their state). A public read that takes
      // ids, so it is limited per visitor IP like the catalog. The flag goes
      // first: with FF_PLATES_V1 off the route is a 404 that counts against
      // no limit (the handler repeats the check).
      matcher: "/store/cottage-food/disclosures",
      method: "GET",
      middlewares: [
        requireFeatureFlagMiddleware("PLATES_V1"),
        trustProxyMiddleware,
        publicCatalogRateLimiter,
      ],
    },
    {
      // The published commission schedule. Read-only, no seller-specific data,
      // and deliberately as open as the catalog: the whole point of the page it
      // backs is that anyone can check our take rate without an account.
      matcher: "/store/fee-schedule",
      middlewares: [
        trustProxyMiddleware,
        publicStoreCorsMiddleware,
        publicCatalogRateLimiter,
      ],
    },
    {
      // Keyless fallback stays public + IP rate-limited. When a connect.js
      // publishable key IS present, optionalEmbedKey validates it and enforces
      // the vendor's connect_domains origin allow-list (401/403 on failure).
      matcher: "/store/vendors/**",
      middlewares: [
        trustProxyMiddleware,
        publicStoreCorsMiddleware,
        publicCatalogRateLimiter,
        optionalEmbedKey,
      ],
    },
    // ============================================================
    // connect.js embed network — key-required write/runtime endpoints
    // ============================================================
    // Bookings, reviews, chat-start, and analytics ingestion. Open CORS
    // (reflect origin) so connect.js can call from any vendor site; every
    // request is gated by a valid publishable key from an allowed origin and
    // rate-limited per key.
    {
      matcher: "/store/embed/**",
      middlewares: [
        trustProxyMiddleware,
        embedCorsMiddleware,
        requireEmbedKey,
        // Per-key AND per-IP: the publishable key is public and Origin is
        // spoofable, so connect_domains is advisory — the per-IP cap is the real
        // anti-abuse backstop for a single source.
        embedKeyRateLimiter,
        embedIpRateLimiter,
      ],
    },
    {
      // Verified-purchase reviews — require a logged-in customer.
      matcher: "/store/reviews",
      method: "POST",
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    {
      // Order claims are read and written against a customer's own orders, so
      // the actor must be resolved before the handler checks order ownership.
      matcher: "/store/order-claims",
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    {
      // Buyer return requests, likewise against the customer's own orders.
      // Mercur's b2c-core registers auth for `/store/return-request/*` only,
      // which does not cover the bare path the route serves.
      matcher: "/store/return-request",
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    {
      // Core's POST /store/returns takes a publishable key and any order id,
      // and writes a return its seller cannot see. Buyers use the route above.
      // See middlewares/refuse-core-store-return.ts.
      matcher: "/store/returns",
      method: "POST",
      middlewares: [refuseCoreStoreReturnCreate],
    },
    // ============================================================
    // CSRF: reject forged cross-site, cookie-authenticated writes
    // ============================================================
    // admin-panel and vendor-panel authenticate with session cookies, so a
    // forged cross-site write riding the operator's/seller's cookie would
    // execute even though CORS withholds the response. enforceSameOriginForCookieAuth
    // requires a first-party Origin/Referer on state-changing methods for
    // cookie-authenticated requests (bearer-only and safe methods are exempt).
    // See src/shared/csrf-guard.ts. The storefront uses bearer tokens (/store/**)
    // and is intentionally not covered here.
    {
      matcher: "/admin/**",
      middlewares: [enforceSameOriginForCookieAuth],
    },
    {
      matcher: "/vendor/**",
      middlewares: [enforceSameOriginForCookieAuth],
    },
    // Block vendor access to API key management endpoints
    // Vendors should not be able to create, read, update, or delete API keys
    {
      matcher: "/vendor/api-keys",
      middlewares: [
        (req: MedusaRequest, res: MedusaResponse) => {
          res.status(403).json({
            message: "Vendors do not have access to API key management",
            type: "forbidden",
          });
        },
      ],
    },
    {
      matcher: "/vendor/api-keys/**",
      middlewares: [
        (req: MedusaRequest, res: MedusaResponse) => {
          res.status(403).json({
            message: "Vendors do not have access to API key management",
            type: "forbidden",
          });
        },
      ],
    },
    // Literal-path alias for the Ed25519 publishing keyset the Blackout
    // client pins (W3). A `.well-known` route DIRECTORY is dropped by tsc at
    // `medusa build` (dot-dirs are excluded from the `**/*` include glob), so
    // the dotted path is served here as a terminating middleware; the real
    // route lives at /well-known/freeblackmarket-publishing-keys.json.
    {
      matcher: "/.well-known/freeblackmarket-publishing-keys.json",
      method: "GET",
      middlewares: [servePublishingKeys],
    },
    // Ensure all vendor routes (including nested plugin routes) are guarded
    {
      matcher: "/vendor/**",
      middlewares: [vendorCorsMiddleware, ensureSellerContext],
    },
    // CORS for auth seller registration status (uses vendor CORS since it's called by vendor panel)
    {
      matcher: "/auth/seller/registration-status",
      middlewares: [vendorCorsMiddleware],
    },
    // CORS for seller registration request (vendor panel signup)
    {
      matcher: "/auth/seller/register-request",
      middlewares: [vendorCorsMiddleware],
    },
    // CORS for custom admin routes (requests, sellers, etc.)
    {
      matcher: "/admin/requests*",
      middlewares: [adminCorsMiddleware],
    },
    {
      matcher: "/admin/sellers*",
      middlewares: [adminCorsMiddleware],
    },
    {
      matcher: "/admin/backfill-seller-auth",
      middlewares: [
        adminCorsMiddleware,
        authenticate("user", ["bearer", "session"]),
      ],
    },
    {
      matcher: "/admin/auth-debug",
      middlewares: [
        adminCorsMiddleware,
        authenticate("user", ["bearer", "session"]),
      ],
    },
    // ============================================================
    // /v1/** — Marketplace plugins / Creator Studio API
    // ============================================================
    // CORS for all /v1 routes (covers seller, public marketplace, checkout, admin)
    {
      matcher: "/v1/**",
      middlewares: [vendorCorsMiddleware],
    },
    // Seller routes — require seller bearer auth and resolved seller context
    {
      matcher: "/v1/seller/**",
      middlewares: [authenticate("seller", "bearer"), requireSellerContextV1],
    },
    // Admin marketplace routes — require platform admin auth
    {
      matcher: "/v1/admin/**",
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // /v1/marketplace/** and /v1/checkout/** are intentionally unauthenticated
    // (public listings + cart-token-based checkout). CORS above is sufficient.

    // Apply security headers to all routes
    {
      matcher: "/*",
      middlewares: [securityHeadersMiddleware],
    },
    // Product feed - public XML feed for Google Shopping/Facebook
    {
      matcher: "/product-feed",
      method: "GET",
      middlewares: [validateAndTransformQuery(productFeedQuerySchema, {})],
    },
    // Vendor seller routes - normalize email and rate limit to prevent spam
    {
      matcher: "/vendor/sellers",
      method: "POST",
      middlewares: [vendorRegistrationRateLimiter, normalizeEmailMiddleware],
    },
    // Vendor registration endpoint - dedicated route for seller registration
    // This avoids conflicts with MercurJS's /vendor/sellers route validation
    {
      matcher: "/vendor/register",
      method: "POST",
      middlewares: [vendorRegistrationRateLimiter, normalizeEmailMiddleware],
    },
    // Email verification completes registration AND approves the seller, so it
    // is a credential-redemption endpoint: rate limited like registration so a
    // token cannot be brute-forced by volume.
    {
      matcher: "/vendor/verify-email",
      method: "POST",
      middlewares: [vendorRegistrationRateLimiter],
    },
    // Vendor product creation - enforce playbook × listing-type compatibility
    // pre-commit (replaces the productsCreated workflow hook, which collided
    // with mercurjs b2c-core's single-handler registration).
    {
      matcher: "/vendor/products",
      method: "POST",
      middlewares: [enforceListingTypeAllowed],
    },
    {
      matcher: "/vendor/seller-products",
      method: "POST",
      middlewares: [enforceListingTypeAllowed],
    },
    // Mercur's variant create: only inventory items of the caller's own store
    // (the create routes check theirs in the handler; this one is Mercur's).
    {
      matcher: "/vendor/products/:id/variants",
      method: "POST",
      middlewares: [refuseOtherStoresVariantItems],
    },
    // Auth write routes - login and register (tighter rate limit)
    {
      matcher: "/auth/*",
      method: "POST",
      middlewares: [authRateLimiter, normalizeEmailMiddleware],
    },
    // Registering an address that already has a login: refused the way Medusa
    // refuses one whose login has an actor, because its emailpass provider
    // re-passwords a login with no actor and hands over its token. Medusa's
    // own route shape, deciding on the decoded provider param: a literal
    // `emailpass` segment missed `%65mailpass`. The sorter runs the `/auth/*`
    // entry above first (wildcard before param), so the address is normalised
    // and the call counted before this looks it up.
    // See middlewares/refuse-taken-email-registration.ts.
    {
      matcher: "/auth/:actor_type/:auth_provider/register",
      method: "POST",
      middlewares: [refuseTakenEmailRegistration],
    },
    // Auth read routes - session checks, status reads (generous rate limit)
    {
      matcher: "/auth/*",
      method: "GET",
      middlewares: [authSessionRateLimiter],
    },
    {
      matcher: "/auth/seller/emailpass",
      method: "POST",
      middlewares: [validatePasswordMiddleware],
    },
    // Password reset - stricter rate limit
    {
      matcher: "/auth/*/reset-password",
      method: "POST",
      middlewares: [strictAuthRateLimiter, normalizeEmailMiddleware],
    },
    // Password update - prevent password reuse
    {
      matcher: "/auth/*/emailpass/update",
      method: "POST",
      middlewares: [preventPasswordReuseMiddleware],
    },
    // Store customer routes.
    //
    // Issue #97: the rate limiter here used to be method-less, and Medusa
    // registers a method-less entry with `app.use`, which prefix-matches. So
    // the 20-per-minute IP-keyed auth budget also covered every
    // /store/customers/me/** read, and because the storefront calls those
    // server-side, all shoppers shared it. Registration keeps the auth budget
    // (POST, exact path); a signed-in customer's own account gets an
    // actor-keyed budget, and the data-rights endpoints a strict one. Email
    // normalisation stays method-less, as it was.
    {
      matcher: "/store/customers",
      middlewares: [normalizeEmailMiddleware],
    },
    {
      matcher: "/store/customers",
      method: "POST",
      middlewares: [authRateLimiter],
    },
    {
      matcher: "/store/customers/me",
      middlewares: [storeCustomerAccountRateLimiter],
    },
    {
      matcher: "/store/customers/me/data-export",
      method: "GET",
      middlewares: [storeCustomerDataRightsRateLimiter],
    },
    {
      matcher: "/store/customers/me/deletion",
      method: "POST",
      middlewares: [storeCustomerDataRightsRateLimiter],
    },
    // Proof of delivery: the PIN guess budget (storeDeliveryProofRateLimiter).
    // `POST /:id` is listed because the ?x=/proof twin in
    // food-deliveries/[id]/route.ts reaches the same handler; its only other
    // answer is 404. The community-write authenticate above is sorted ahead
    // of these, so the bucket is keyed by the courier's actor id;
    // store-delivery-proof-rate-limit.unit.spec.ts pins that order.
    {
      matcher: "/store/food-deliveries/:id/proof",
      method: "POST",
      middlewares: [storeDeliveryProofRateLimiter],
    },
    {
      matcher: "/store/food-deliveries/:id",
      method: "POST",
      middlewares: [storeDeliveryProofRateLimiter],
    },
    // Identity keys in customer metadata (blackout_user_id, mxid,
    // mxid_source) are server-owned: Medusa's store validators accept any
    // metadata, and the Blackout checkout's mxid fallback trusts them.
    {
      matcher: "/store/customers",
      method: "POST",
      middlewares: [refuseServerOwnedCustomerMetadata],
    },
    {
      matcher: "/store/customers/me",
      method: "POST",
      middlewares: [refuseServerOwnedCustomerMetadata],
    },
    // Admin user routes
    {
      matcher: "/admin/users",
      middlewares: [normalizeEmailMiddleware],
    },
    // Admin invite routes
    {
      matcher: "/admin/invites",
      middlewares: [normalizeEmailMiddleware],
    },
    // Vendor registration status - handles its own token verification to support pending users
    // (removed middleware - endpoint uses AUTHENTICATE = false and verifies token manually)
    // Vendor sellers/me route - seller authentication for profile access
    {
      matcher: "/vendor/sellers/me",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/sellers/me",
      method: "POST",
      middlewares: [validateAndTransformBody(PostVendorSellersMeBodySchema)],
    },
    {
      matcher: "/vendor/sellers/me/extensions",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/sellers/me/extensions",
      method: "POST",
      middlewares: [
        validateAndTransformBody(PostVendorSellerExtensionsBodySchema),
      ],
    },
    {
      matcher: "/vendor/me",
      middlewares: [authenticate("seller", "bearer")],
    },
    // "My Website" tab — Connect settings + Launch provisioning
    {
      matcher: "/vendor/website",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/website",
      method: "POST",
      middlewares: [validateAndTransformBody(PostVendorWebsiteBodySchema)],
    },
    {
      matcher: "/vendor/website/launch",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/website/launch",
      method: "POST",
      middlewares: [validateAndTransformBody(PostVendorWebsiteLaunchBodySchema)],
    },
    {
      matcher: "/vendor/hermes/runtime",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/hermes/runtime",
      method: "POST",
      middlewares: [
        validateAndTransformBody(PostVendorHermesRuntimeBodySchema),
      ],
    },
    // Vendor delivery routes - seller authentication
    {
      matcher: "/vendor/deliveries/*",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/delivery-zones/*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Phase 1 rollout: runtime module gates
    {
      matcher: "/vendor/pos/*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("POS_V1"),
        requirePlanFeature("vendor.pos"),
      ],
    },
    {
      matcher: "/vendor/products/*/weight-pricing",
      middlewares: [requireFeatureFlagMiddleware("WEIGHT_PRICING_V1")],
      method: "POST",
    },
    {
      matcher: "/store/delivery-batches*",
      middlewares: [requireFeatureFlagMiddleware("PICK_PACK_V1")],
    },
    {
      // hawala-ledger `VendorAdvance` is quiescent under Posture A pending
      // legal review (docs/POSTURE_A_COMPLIANCE.md). These routes were live
      // behind seller auth alone until 2026-09-06; they stay dark unless an
      // operator flips the flag.
      matcher: "/vendor/hawala/advances*",
      middlewares: [requireFeatureFlagMiddleware("VENDOR_ADVANCES_V1")],
    },
    {
      // hawala-ledger `InvestmentPool` / `Investment` are quiescent under
      // Posture A unless and until an offering is structured under a securities
      // exemption (docs/POSTURE_A_COMPLIANCE.md). A vendor could create an
      // ACTIVE pool with a chosen ROI type behind seller auth alone, and a
      // customer could fund one from an ACH-topped wallet, until 2026-09-09.
      // Same disposition as VendorAdvance above; see
      // docs/TRANSMUTATION_STRATEGY.md §7.2.
      matcher: "/vendor/hawala/pools*",
      middlewares: [requireFeatureFlagMiddleware("INVESTMENT_POOLS_V1")],
    },
    {
      // Phase 1b (docs/BMC_SURVIVAL_PROGRAMS.md Decision 6a): verified
      // nonprofit partner_orgs as record-only VendorAdvance recipients. The
      // three org-advance admin routes need BOTH FF_VENDOR_ADVANCES_V1 (the
      // feature is quiescent, see the vendor matcher above) AND
      // FF_NONPROFIT_PARITY_V1; neither flag alone opens them, and the handlers
      // repeat both checks. Both flags stay unset everywhere until counsel
      // clears L26.
      matcher: "/admin/hawala/advances/orgs*",
      middlewares: [
        requireFeatureFlagMiddleware("VENDOR_ADVANCES_V1"),
        requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1"),
      ],
    },
    {
      // SD-40: payout holds and card-refund assignment exist only once card
      // orders reach the ledger. The handlers repeat the check.
      matcher: "/admin/hawala/card-refunds*",
      middlewares: [requireFeatureFlagMiddleware("CARD_ORDER_LEDGER_V1")],
    },
    {
      matcher: "/admin/hawala/payout-holds*",
      middlewares: [requireFeatureFlagMiddleware("CARD_ORDER_LEDGER_V1")],
    },
    {
      // SD-44 (a): assigning dispute fees the automatic rule puts on no one.
      matcher: "/admin/hawala/dispute-fees*",
      middlewares: [requireFeatureFlagMiddleware("CARD_ORDER_LEDGER_V1")],
    },
    {
      matcher: "/admin/hawala/pools*",
      middlewares: [requireFeatureFlagMiddleware("INVESTMENT_POOLS_V1")],
    },
    // Phase 1b (docs/BMC_SURVIVAL_PROGRAMS.md Decision 6b): nonprofit-carried
    // pools. The three carrier routes sit under the `/admin/hawala/pools*`
    // INVESTMENT_POOLS_V1 matcher above AND need FF_NONPROFIT_PARITY_V1 here;
    // neither flag alone opens them, and the handlers repeat the parity check.
    // Both flags stay unset everywhere until counsel clears L26.
    {
      matcher: "/admin/hawala/pools/*/carrier",
      method: "POST",
      middlewares: [requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    {
      matcher: "/admin/hawala/pools/*/carrier-contributions",
      method: "POST",
      middlewares: [requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    {
      matcher: "/admin/hawala/pools/*/carrier-distributions",
      method: "POST",
      middlewares: [requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    // Phase 1b (docs/BMC_SURVIVAL_PROGRAMS.md Decision 8): designated legacy
    // pool funds — the report and the per-investment wind-down return. Under
    // the `/admin/hawala/pools*` INVESTMENT_POOLS_V1 matcher above AND
    // FF_NONPROFIT_PARITY_V1 here; neither flag alone opens them, and the
    // handlers (and the service) repeat the parity check. Both flags stay
    // unset everywhere until counsel clears L26.
    {
      matcher: "/admin/hawala/pools/designated",
      method: "GET",
      middlewares: [requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    {
      matcher: "/admin/hawala/pools/*/designated-returns",
      method: "POST",
      middlewares: [requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    {
      matcher: "/store/hawala/pools*",
      middlewares: [requireFeatureFlagMiddleware("INVESTMENT_POOLS_V1")],
    },
    // Phase 1b (docs/BMC_SURVIVAL_PROGRAMS.md Decision 7): a contribution to a
    // nonprofit-CARRIED pool, a direct charge on the carrier's own connected
    // account. Under the `/store/hawala/pools*` INVESTMENT_POOLS_V1 glob above
    // (express 4's `*` spans path segments; pinned in the route's spec) AND
    // FF_NONPROFIT_PARITY_V1 here; neither flag alone opens it, and the
    // handler repeats both checks. Rate-limited like the donation checkout.
    // Both flags stay unset everywhere until counsel clears L26.
    {
      matcher: "/store/hawala/pools/*/contributions",
      method: "POST",
      middlewares: [standardRateLimiter, requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    {
      // Flag FIRST, then a required customer: with INVESTMENT_POOLS_V1 off an
      // anonymous caller still gets 404 feature_disabled, so the dark surface
      // does not reveal itself with a 401. One entry, so the order is this
      // array's and not the route sorter's. Both handlers also 401 on their own.
      matcher: "/store/hawala/investments*",
      middlewares: [
        requireFeatureFlagMiddleware("INVESTMENT_POOLS_V1"),
        authenticate("customer", ["bearer", "session"]),
      ],
    },
    // The nested route sets (see the imports). Store hawala: FF_CUSTOMER_WALLET_V1
    // first, then a required customer, on wallet / bank-accounts / transactions
    // / deposit / withdraw (flag off: 404 feature_disabled to every caller,
    // before auth or a limiter runs), and the money-path rate limits; `/store/hawala/pools*` stays public and the
    // contributions POST above stays guest-capable — optional customer auth on
    // /store comes from the framework itself. Vendor hawala and wellness: rate
    // limits only (Mercur already requires seller auth on /vendor/*). Store
    // collective and mutual-aid: required customer on the writes (every handler
    // also 401s). Deliveries: the only auth `/deliveries/:id/*` has — it is
    // outside every framework default. Vendor inventory: Mercur's inventory-level
    // and item writes, its stock-location DELETE and a reservation's line item
    // refused unless every record named is the caller's store's (Mercur's own
    // batch check compares two empty lists; the rest checked nothing that held).
    ...storeHawalaMiddlewareRoutes,
    // The unified member portal (docs/contracts/unified-portal-v1.md):
    // FF_UNIFIED_PORTAL_V1 first, then a customer bearer, then the live-login
    // check, then the per-actor limiters (store/portal/_middlewares.ts).
    ...storePortalMiddlewareRoutes,
    ...vendorHawalaMiddlewareRoutes,
    ...vendorWellnessMiddlewareRoutes,
    ...vendorInventoryOwnershipMiddlewareRoutes,
    ...vendorStockLocationOwnershipMiddlewareRoutes,
    ...vendorReservationOwnershipMiddlewareRoutes,
    ...storeCollectiveMiddlewareRoutes,
    ...mutualAidMiddlewareRoutes,
    ...storePublicFieldsMiddlewares,
    ...deliveryMiddlewareRoutes,
    // Medusa's payment webhook, POST /hooks/payment/:provider: the Stripe
    // events its handler would act on (payment_intent created, processing,
    // amount_capturable_updated, succeeded) are answered 200 and dropped
    // before it runs, because its processPaymentWorkflow completes a cart
    // Mercur already completed again and refunds it on the failure
    // (src/api/middlewares/payment-webhook-filter.ts). Every other event, the
    // failure, refund and dispute ones FBM's subscribers read included,
    // reaches Medusa's route with its raw body untouched.
    ...paymentWebhookMiddlewareRoutes,
    // Medusa's POST /store/payment-collections/:id/payment-sessions: a session
    // on Medusa's manual provider (pp_system_*), which charges nobody, is
    // refused 400 manual_payment_not_allowed unless
    // FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1. The completion guards alone could be
    // raced at the main checkout: a manual session opened between the guard's
    // read and Mercur's was paid on
    // (src/api/middlewares/manual-payment-session-guard.ts).
    ...manualPaymentSessionMiddlewareRoutes,
    // The main checkout, POST /store/carts/:id/complete (Mercur's route), has
    // three middlewares of FBM's, and they run in the order this file declares
    // them (one matcher and method: the route sorter keeps declaration order).
    // 1. FBM's cart-completion guards, the tier, Coalition Credits,
    //    order-cycle and manual-payment-provider ones, which Mercur's workflow
    //    never runs (SD-54,
    //    SD-72 (a); src/api/middlewares/cart-completion-guards.ts). It also
    //    answers 409 itself for a cart Medusa's own workflow completed (which
    //    Mercur's run would cancel the payment of), a cart that owes nothing,
    //    a cart holding a line from a seller that is not active, and a cart it
    //    cannot check. It goes first: it writes nothing but, on the inactive
    //    seller's refusal, the deletion of the cart's open payment sessions,
    //    which releases the buyer's card hold.
    // 2. The payment-amount check, from the spread below (SD-115). It can
    //    write (it puts a refused cart's payment side right, and retires
    //    orphaned payments before a completion goes on), so it runs only for a
    //    cart the guards let through.
    // 3. The SD-53 check that Mercur's run finished, further down.
    // src/api/__tests__/main-checkout-middleware-order.unit.spec.ts pins this
    // order with Medusa's own loader and sorter.
    {
      matcher: "/store/carts/:id/complete",
      method: "POST",
      middlewares: [refuseGuardedCartCompletion],
    },
    ...cartPaymentMiddlewareRoutes,
    {
      matcher: "/vendor/hawala/payments*",
      middlewares: [
        requireFeatureFlagMiddleware("INVOICING_V1"),
        requirePlanFeature("vendor.invoicing"),
      ],
    },
    {
      matcher: "/vendor/woocommerce/*",
      middlewares: [
        requireFeatureFlagMiddleware("CHANNEL_SYNC_V1"),
        requirePlanFeature("vendor.channel_sync"),
      ],
    },
    // The Buyer Center: demand pools, buyer networks, group bargaining.
    // Scoped to `/vendor/collective/*` only — the `/store/collective/*` routes
    // are the buyer-facing side and must stay open (gating them would hide
    // pools from the very people they exist to gather), and `/admin/collective`
    // is operator-internal. Two vendor routes are affected, both of which
    // organise purchasing across many suppliers and neither of which a lone
    // seller can use meaningfully.
    {
      matcher: "/vendor/collective*",
      // Plan gate only, deliberately no feature flag. A flag defaults to off
      // and answers 404 — which would make a working feature vanish for
      // everyone until an env var was set. That is an outage, not packaging.
      // A 402 says "this costs money" and carries an upgrade path, which is
      // what selling it actually requires.
      middlewares: [requirePlanFeature("vendor.buyer_network")],
    },
    // BMC Survival Programs, Phase 1 item 3: shared-goal Coalition campaigns
    // (docs/BMC_SURVIVAL_PROGRAMS.md). Only the FOUR new shared-goal routes are
    // flag-gated — the `/store/collective*` matcher above stays unflagged for
    // the reason it gives. The public reads answer 404 feature_disabled when
    // FF_SHARED_GOAL_COALITION_V1 is off; the host-only writes check the actor
    // against the campaign's HOST participant in the handler (forbidden(),
    // 403 always). Creating a SHARED_GOAL campaign through the unflagged
    // POST /store/collective/campaigns is refused by the handler (409) when
    // the flag is off, and the unflagged list excludes shared-goal rows.
    {
      matcher: "/store/collective/campaigns/:id/progress",
      method: "GET",
      middlewares: [requireFeatureFlagMiddleware("SHARED_GOAL_COALITION_V1")],
    },
    {
      matcher: "/store/collective/campaigns/:id/impact-report",
      method: "GET",
      middlewares: [requireFeatureFlagMiddleware("SHARED_GOAL_COALITION_V1")],
    },
    {
      matcher: "/store/collective/campaigns/:id/participants",
      method: "POST",
      middlewares: [requireFeatureFlagMiddleware("SHARED_GOAL_COALITION_V1")],
    },
    {
      matcher: "/store/collective/campaigns/:id/milestones",
      method: "POST",
      middlewares: [requireFeatureFlagMiddleware("SHARED_GOAL_COALITION_V1")],
    },
    // Outbound sales channels. Same flag and same plan key as the inbound
    // sync above — connecting a channel is one capability regardless of which
    // way the products travel, and splitting it would mean selling a vendor
    // "sync" that only worked in one direction.
    {
      matcher: "/vendor/channels*",
      middlewares: [
        requireFeatureFlagMiddleware("CHANNEL_SYNC_V1"),
        requirePlanFeature("vendor.channel_sync"),
      ],
    },
    // Phase 0 contracts: executable JSON boundaries on route payloads
    {
      matcher: "/vendor/inventory-sync/events",
      method: "POST",
      middlewares: [
        requireFeatureFlagMiddleware("CHANNEL_SYNC_V1"),
        requirePlanFeature("vendor.channel_sync"),
        validateAndTransformBody(PostInventorySyncEventBody),
      ],
    },
    {
      matcher: "/vendor/products/:id/weight-pricing",
      method: "POST",
      middlewares: [
        requireFeatureFlagMiddleware("WEIGHT_PRICING_V1"),
        validateAndTransformBody(PostWeightPricingRuleBody),
      ],
    },
    {
      matcher: "/vendor/pick-pack/batches",
      method: "POST",
      middlewares: [
        requireFeatureFlagMiddleware("PICK_PACK_V1"),
        requirePlanFeature("vendor.pick_pack"),
        validateAndTransformBody(PostPickPackBatchBody),
      ],
    },
    {
      matcher: "/vendor/invoices*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("INVOICING_V1"),
        requirePlanFeature("vendor.invoicing"),
      ],
    },
    // Vendor Quest engine + its opt-in substrate/vertical modules. Each is
    // feature-flagged independently so enabling one never forces another.
    {
      matcher: "/vendor/quests*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("VENDOR_QUESTS_V1"),
        requirePlanFeature("vendor.quests"),
      ],
    },
    {
      matcher: "/vendor/production-batches*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("PRODUCTION_LEDGER_V1"),
        requirePlanFeature("vendor.production_ledger"),
      ],
    },
    {
      matcher: "/vendor/production-costs*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("PRODUCTION_COSTING_V1"),
        requirePlanFeature("vendor.production_ledger"),
      ],
    },
    // Recipe costing (Plates Phase 5, PL-5): the same kill switch and the
    // same plan key as batch costing, so the two go on and off together.
    // Then a budget per store (60 a minute, every route and verb): a costing
    // is CPU-bound in its price search (PL-5 review, finding 3).
    {
      matcher: "/vendor/production-recipes*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("PRODUCTION_COSTING_V1"),
        requirePlanFeature("vendor.production_ledger"),
        vendorProductionRecipesRateLimiter,
      ],
    },
    {
      matcher: "/vendor/funds*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("FUND_ACCOUNTING_V1"),
        requirePlanFeature("vendor.fund_accounting"),
      ],
    },
    {
      matcher: "/vendor/aid-network*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("AID_NETWORK_V1"),
      ],
    },
    {
      matcher: "/vendor/vault*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("DOCUMENT_VAULT_V1"),
        requirePlanFeature("vendor.document_vault"),
      ],
    },
    {
      matcher: "/vendor/nursery*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("NURSERY_VERTICAL_V1"),
        requirePlanFeature("vendor.nursery"),
      ],
    },
    // Plates pilot: what FBM's sources say about a state's home-based food
    // rules, for the seller to read. Flag-gated (404 when off) and not
    // plan-gated: this is information every seller is shown, on every plan.
    {
      matcher: "/vendor/plates*",
      middlewares: [
        authenticate("seller", "bearer"),
        requireFeatureFlagMiddleware("PLATES_V1"),
      ],
    },
    // Plan self-service. Authenticated but deliberately NOT plan-gated: a
    // vendor must always be able to see and change their own plan, especially
    // when that plan is the reason something else is denied.
    {
      matcher: "/vendor/plan/*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Promoted-listing status + purchase. Authenticated and not plan-gated:
    // promotion is bought per-period, not included in a tier, so gating it on
    // a plan feature would hide the price list from exactly the vendors most
    // likely to buy it. The purchase route grants nothing until its charge is
    // PAID, so no additional gate is needed in front of it.
    {
      matcher: "/vendor/promotion*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Add-on pack catalog + purchase. Same posture as promotions for the same
    // reasons: the price list stays visible to every plan, and the purchase
    // route grants nothing until its charge is PAID.
    {
      matcher: "/vendor/addons*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Charge ledger + payment-method setup. Not plan-gated: a vendor must
    // always be able to see and settle their balance — especially one whose
    // access was reduced because of an unpaid balance.
    {
      matcher: "/vendor/billing*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Plan usage against allowances. Not plan-gated for the same reason as
    // billing, and more so: the vendor closest to a ceiling is the one on the
    // smallest plan, and gating this would hide the number from them.
    {
      matcher: "/vendor/usage",
      middlewares: [authenticate("seller", "bearer")],
    },
    // What this seller's organization grants them, when they are inside one.
    // `attachStorefrontContext` rather than `requireStorefrontContext`: the
    // required form 400s without the two context headers, which the vendor
    // panel does not send. Not plan-gated, same reasoning as usage — it
    // describes the seller's own commercial position.
    {
      matcher: "/vendor/tenancy/context",
      middlewares: [authenticate("seller", "bearer"), attachStorefrontContext()],
    },
    // Stripe webhook for vendor charges. Signature-verified in the handler;
    // the raw body must survive parsing or constructEvent verifies nothing.
    {
      matcher: "/webhooks/vendor-billing/stripe",
      method: "POST",
      bodyParser: { preserveRawBody: true },
      middlewares: [standardRateLimiter],
    },
    // Stripe Connect webhook: connected-account events for direct-charge
    // donations, signed with STRIPE_CONNECT_WEBHOOK_SECRET (503 when unset).
    // Dark with FF_NONPROFIT_PARITY_V1 off (the handler repeats the check).
    // Same raw-body rule. docs/POSTURE_A_COMPLIANCE.md rule 10.
    {
      matcher: "/webhooks/stripe-connect",
      method: "POST",
      bodyParser: { preserveRawBody: true },
      middlewares: [standardRateLimiter, requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1")],
    },
    // Embeddable storefront keys. No runtime feature flag — connect.js is
    // always available as a platform capability; the plan decides who may
    // mint keys for it.
    {
      matcher: "/vendor/embed-keys*",
      middlewares: [
        authenticate("seller", "bearer"),
        requirePlanFeature("vendor.embed"),
      ],
    },
    // Driver routes - driver authentication
    {
      matcher: "/driver/*",
      middlewares: [authenticate("driver", "bearer")],
    },
    // Courier routes for food distribution
    {
      matcher: "/store/couriers/me/*",
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    // Store subscription routes - customer authentication
    {
      matcher: "/store/subscriptions",
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    {
      matcher: "/store/subscriptions/*",
      middlewares: [authenticate("customer", ["bearer", "session"])],
    },
    // Vendor subscription routes - seller authentication
    {
      matcher: "/vendor/subscriptions",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/subscriptions/*",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/donations/*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Vendor requests routes - seller authentication
    {
      matcher: "/vendor/requests",
      middlewares: [authenticate("seller", "bearer")],
    },
    {
      matcher: "/vendor/requests/*",
      middlewares: [authenticate("seller", "bearer")],
    },
    // Tenancy administration routes
    {
      matcher: "/admin/tenancy/*",
      middlewares: [authenticate("user", ["bearer", "session"])],
    },
    // Hard storefront context boundary for donation + automation operations
    {
      matcher: "/admin/donations/beneficiaries",
      middlewares: [authenticate("user", ["bearer", "session"]), requireStorefrontContext(["org_owner", "storefront_admin"])],
    },
    {
      matcher: "/admin/donations/settings",
      method: "GET",
      middlewares: [authenticate("user", ["bearer", "session"]), requireStorefrontContext(["finance_viewer", "storefront_admin", "org_owner"])],
    },
    {
      matcher: "/admin/donations/settings",
      method: "POST",
      middlewares: [authenticate("user", ["bearer", "session"]), requireStorefrontContext(["org_owner", "storefront_admin"], "tier2_aligned_org")],
    },
    {
      matcher: "/admin/donations/report",
      middlewares: [authenticate("user", ["bearer", "session"]), requireStorefrontContext(["finance_viewer", "storefront_admin", "org_owner"], "tier1_verified")],
    },
    // BMC Survival Programs, Phase 1: direct-charge donation checkout. Dark
    // until FF_NONPROFIT_PARITY_V1 is set (the handler repeats the check and
    // also requires the stripe_connect_direct provider to be registered).
    // Customer auth is optional here, as on every /store route: guests may
    // donate; a signed-in donor's id is recorded for their receipt.
    {
      matcher: "/store/donations/checkout",
      method: "POST",
      middlewares: [
        standardRateLimiter,
        requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1"),
      ],
    },
    // BMC Survival Programs, Phase 1: pilot-partner org records
    // (docs/BMC_SURVIVAL_PROGRAMS.md §2 item 1). Operator-only and dark until
    // FF_NONPROFIT_PARITY_V1 is set; the handlers repeat the flag check. The
    // glob also covers POST /admin/partners/orgs/:key/verify (express 4's `*`
    // spans path segments; pinned in verify-route.unit.spec.ts).
    {
      matcher: "/admin/partners/orgs*",
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        requireFeatureFlagMiddleware("NONPROFIT_PARITY_V1"),
      ],
    },
    // Black Mask provisioning channel (F3): the operator's delivery list and
    // dead-letter replay. Operator-only and dark until
    // FF_BLACK_MASK_PROVISIONING_V1 is set; the handlers repeat the flag
    // check. The glob covers /admin/black-mask/deliveries/:id/replay.
    {
      matcher: "/admin/black-mask*",
      middlewares: [
        authenticate("user", ["bearer", "session"]),
        requireFeatureFlagMiddleware("BLACK_MASK_PROVISIONING_V1"),
      ],
    },
    // Rental routes - admin
    {
      matcher: "/admin/products/:id/rental-config",
      method: "POST",
      middlewares: [validateAndTransformBody(PostRentalConfigBodySchema)],
    },
    {
      matcher: "/admin/rentals/:id",
      method: "POST",
      middlewares: [validateAndTransformBody(PostRentalStatusBodySchema)],
    },
    // Rental routes - store
    {
      matcher: "/store/products/:id/rental-availability",
      method: "GET",
      middlewares: [validateAndTransformQuery(GetRentalAvailabilitySchema, {})],
    },
    {
      matcher: "/store/carts/:id/line-items/rentals",
      method: "POST",
      middlewares: [validateAndTransformBody(PostCartItemsRentalsBody)],
    },
    // SD-53: the main checkout. Mercur's route does not check that its run
    // finished (a stalled one was answered 500); while the completion is
    // still unfinished after a settle window, whatever it answered is
    // replaced with 409 cart_completion_incomplete
    // (src/api/middlewares/cart-completion-finished.ts). The last of the
    // route's three middlewares (the guards and the payment-amount check run
    // before it; see the entry above `...cartPaymentMiddlewareRoutes`).
    {
      matcher: "/store/carts/:id/complete",
      method: "POST",
      middlewares: [refuseUnfinishedCartCompletion],
    },
    // SD-36 (8): Medusa's admin cancel refunds or voids the order's whole
    // payment collection, and on a Mercur multi-seller cart that collection is
    // every seller's. Refused with 409 when another order shares it
    // (src/api/middlewares/shared-payment-order-cancel.ts); an order whose
    // collection is its own reaches Medusa's route unchanged.
    {
      matcher: "/admin/orders/:id/cancel",
      method: "POST",
      middlewares: [refuseSharedPaymentOrderCancel],
    },
    // SD-36 (8), the same refusal on Medusa's generic workflow runner, which
    // can start `cancel-order` (or its refund half,
    // `refund-captured-payments-workflow`) by id on any order. Every other
    // workflow id passes; a run of those two that names no single order is
    // refused with 400.
    {
      matcher: "/admin/workflows-executions/:workflow_id/run",
      method: "POST",
      middlewares: [refuseSharedPaymentWorkflowRun],
    },
    // SD-148: the runner is the one way left to start handle-delivery-workflow,
    // which turns a cart into an order with no payment, now that
    // POST /store/deliveries is refused. 403 for that id; every other id passes.
    {
      matcher: "/admin/workflows-executions/:workflow_id/run",
      method: "POST",
      middlewares: [refuseDeliveryWorkflowRun],
    },
    // Ticket booking routes - admin venues
    {
      matcher: "/admin/venues",
      method: "POST",
      middlewares: [validateAndTransformBody(CreateVenueSchema)],
    },
    // Ticket booking routes - admin ticket products
    {
      matcher: "/admin/ticket-products",
      method: "POST",
      middlewares: [validateAndTransformBody(CreateTicketProductSchema)],
    },
    // Ticket booking routes - store seat map
    {
      matcher: "/store/ticket-products/:id/seats",
      method: "GET",
      middlewares: [validateAndTransformQuery(GetTicketProductSeatsSchema, {})],
    },
    // Wholesale application intake: public (publishable key only) and it
    // emails the address in the body, so it is IP-limited like the other
    // anonymous writes. See wholesaleApplicationRateLimiter.
    {
      matcher: "/store/wholesale-application",
      method: "POST",
      middlewares: [wholesaleApplicationRateLimiter],
    },
    // Bug report routes - rate limited; storefront is anonymous-friendly,
    // vendor/admin are keyed by actor.
    {
      matcher: "/store/bug-report",
      method: "POST",
      middlewares: [bugReportAnonymousRateLimiter],
    },
    // Seller and listing reports are anonymous by design (a rights-holder
    // filing a notice need not have an account), so they are capped per client
    // IP, one budget across both. The storefront posts from the reporter's
    // browser, so the IP is theirs.
    {
      matcher: "/store/seller-reports",
      method: "POST",
      middlewares: [trustProxyMiddleware, storeReportRateLimiter],
    },
    {
      matcher: "/store/product-reports",
      method: "POST",
      middlewares: [trustProxyMiddleware, storeReportRateLimiter],
    },
    {
      matcher: "/vendor/bug-report",
      method: "POST",
      middlewares: [bugReportAuthRateLimiter],
    },
    {
      matcher: "/admin/bug-report",
      method: "POST",
      middlewares: [bugReportAuthRateLimiter],
    },
    // FBM Sites — inbound deploy callback (HMAC-verified in the handler).
    {
      matcher: "/webhooks/site-deploy",
      method: "POST",
      middlewares: [standardRateLimiter],
    },
    // Supplier status webhook. Public: the handler verifies a per-supplier
    // HMAC over the raw body (503 while SUPPLIER_WEBHOOK_SECRET is unset), so
    // the raw body must survive parsing, and binds the update to an order
    // forwarded to that supplier. Its own rate-limit bucket.
    {
      matcher: "/webhooks/suppliers/status",
      method: "POST",
      bodyParser: { preserveRawBody: true },
      middlewares: [supplierWebhookRateLimiter],
    },
  ],
  // Sanitizes 5xx error responses in production so internal detail
  // (ORM/SQL text, stack traces) never reaches clients; reuses Medusa's
  // canonical status mapping. See src/shared/error-sanitizer.ts.
  errorHandler: sanitizedErrorHandler(),
});
