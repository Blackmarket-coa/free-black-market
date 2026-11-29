/**
 * Pure helpers for the storefront's two sessions: the shopper's
 * (`_medusa_jwt`) and the in-app seller's (`_fbm_seller_jwt`).
 *
 * Kept free of `next/headers`, fetch and the clock (every function that needs
 * the time is given it) so they can be unit-tested. The cookie and network
 * sides live in `lib/data/{session,vendor-auth,customer}.ts`.
 *
 * WHAT IS TRUSTED FROM A TOKEN HERE, AND WHY THAT IS SAFE
 *
 * Nothing in this file verifies a signature: the storefront does not hold the
 * backend's secret. Claims are read from an unverified decode for three
 * purposes only:
 *
 *   1. to compare two tokens (`sameLogin`): is this seller token the same
 *      login as this customer token;
 *   2. to time a refresh (`decideRefresh`): `exp`, `iat`;
 *   3. to decide whether a token the backend has just answered with may be
 *      stored (`acceptRefreshedToken`).
 *
 * None of them grants anything. Every call that reads or writes data carries
 * the token to the backend, which verifies the signature, the actor and (on
 * the portal's routes) the live login. So the most a forged or edited cookie
 * can change is what the storefront decides to SEND or to KEEP on this
 * device, and a forged token it sends is refused there. A forged cookie that
 * claims another login cannot reach that login's data: it would need that
 * login's real token, which already opens the same data on its own.
 *
 * The comparisons fail closed: a token that does not decode, or names no
 * login, is the same login as nothing.
 *
 * WHAT THE SEVEN-DAY RENEWAL LIMIT IS, AND IS NOT
 *
 * `decideRefresh` and `acceptRefreshedToken` make the storefront's own
 * keepers stop renewing a session seven days after the password sign-in that
 * started it. That is all it is: a rule these keepers follow. It is not a
 * boundary on the session:
 *
 *   - the since-cookies it is measured from are not signed (the storefront
 *     holds no secret to sign with), so a member who edits one moves it;
 *   - the backend's `POST /auth/token/refresh` renews any valid token,
 *     however old the session, so anyone holding a copied token renews it
 *     there without the storefront;
 *   - a token that has been refreshed stays valid until its own expiry.
 *
 * So it bounds an unedited browser that only ever talks to the storefront,
 * and nothing else. A real absolute lifetime needs the backend: the sign-in
 * time carried in the token and enforced at refresh, plus revocation.
 */

export type SellerTokenClaims = {
  seller_id: string | null
  actor_type: string | null
  /** Expiry as epoch milliseconds, or null when the token carries none. */
  expires_at: number | null
}

/**
 * Decode a compact JWS payload without verifying it.
 *
 * Verification is the backend's job — every seller call is authorized
 * server-side against the real signature. We decode only to read
 * `app_metadata.seller_id` for display and `exp` for refresh scheduling,
 * so a forged token buys nothing: it would still fail at the API.
 */
export function decodeJwtPayload(
  token: string | null | undefined
): Record<string, unknown> | null {
  if (!token) return null
  try {
    const payload = token.split(".")[1]
    if (!payload) return null
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/")
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
    const decoded = JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
    return decoded && typeof decoded === "object" ? decoded : null
  } catch {
    return null
  }
}

/** Extract the claims the vendor surface cares about. */
export function readSellerClaims(
  token: string | null | undefined
): SellerTokenClaims | null {
  const payload = decodeJwtPayload(token)
  if (!payload) return null

  const appMetadata = (payload.app_metadata ?? {}) as Record<string, unknown>
  const sellerId =
    typeof appMetadata.seller_id === "string" ? appMetadata.seller_id : null
  const actorType =
    typeof payload.actor_type === "string" ? payload.actor_type : null
  const exp = typeof payload.exp === "number" ? payload.exp * 1000 : null

  return { seller_id: sellerId, actor_type: actorType, expires_at: exp }
}

/** True when the token is absent, malformed, or past its expiry. */
export function isTokenExpired(
  token: string | null | undefined,
  now: number
): boolean {
  const claims = readSellerClaims(token)
  if (!claims) return true
  if (claims.expires_at === null) return false
  return now >= claims.expires_at
}

/**
 * Medusa issues seller JWTs with a 1-day lifetime and nothing renews them,
 * so a push-driven "tap the notification, ship the order" flow would log
 * the vendor out every 24h. We refresh well before expiry — but only while
 * the token is still valid, since /auth/token/refresh requires a live
 * bearer.
 */
export const SELLER_TOKEN_REFRESH_WINDOW_MS = 6 * 60 * 60 * 1000

export function shouldRefreshToken(
  token: string | null | undefined,
  now: number
): boolean {
  const claims = readSellerClaims(token)
  if (!claims) return false
  if (claims.expires_at === null) return false
  if (now >= claims.expires_at) return false // already dead: re-login, not refresh
  return claims.expires_at - now <= SELLER_TOKEN_REFRESH_WINDOW_MS
}

/* ---------------------------------------------------------------------------
 * Both sessions: who a token is, whether two tokens are one login, and when
 * the storefront's keepers stop renewing a session.
 * ------------------------------------------------------------------------- */

/**
 * What either session reads from a Medusa token (`generateJwtTokenForAuthIdentity`
 * in `@medusajs/medusa`). Unverified: see the note at the top of this file.
 */
export type TokenClaims = {
  /** The customer id, or the member or seller id; null when the login has none ("" in the token). */
  actor_id: string | null
  actor_type: string | null
  /** The login. The same for a customer token and a seller token of one login. */
  auth_identity_id: string | null
  /** `iat` as epoch milliseconds. */
  issued_at: number | null
  /** `exp` as epoch milliseconds. */
  expires_at: number | null
}

const nonEmptyString = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null

const epochSeconds = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : null

export function readTokenClaims(
  token: string | null | undefined
): TokenClaims | null {
  const payload = decodeJwtPayload(token)
  if (!payload) return null
  return {
    actor_id: nonEmptyString(payload.actor_id),
    actor_type: nonEmptyString(payload.actor_type),
    auth_identity_id: nonEmptyString(payload.auth_identity_id),
    issued_at: epochSeconds(payload.iat),
    expires_at: epochSeconds(payload.exp),
  }
}

/**
 * Whether two tokens belong to one login: both name an `auth_identity_id`
 * and it is the same one. Never the actor: a customer id and a member id are
 * different ids for the same person, and two logins can share neither.
 */
export function sameLogin(
  a: TokenClaims | null | undefined,
  b: TokenClaims | null | undefined
): boolean {
  const login = a?.auth_identity_id
  return Boolean(login) && login === b?.auth_identity_id
}

/**
 * The seller cookie, as the member portal sees it (contract §9):
 *
 * - `none`: no seller token, or one that is expired, unreadable or names no
 *   seller;
 * - `same_login`: a live seller token of the login the customer token names;
 * - `other_login`: a live seller token of any other login, for example one
 *   `/vendor` left on a shared device. The portal ignores it and offers to
 *   sign it out. Also the answer when the customer token cannot be read: a
 *   seller session is this member's only when both tokens say so.
 */
export type SellerSessionState = "none" | "same_login" | "other_login"

export function sellerSessionState(
  customerToken: string | null | undefined,
  sellerToken: string | null | undefined,
  now: number
): SellerSessionState {
  const seller = readTokenClaims(sellerToken)
  if (!seller || seller.actor_type !== "seller" || !seller.actor_id) return "none"
  if (seller.expires_at !== null && now >= seller.expires_at) return "none"
  const customer = readTokenClaims(customerToken)
  return customer?.actor_type === "customer" && sameLogin(customer, seller)
    ? "same_login"
    : "other_login"
}

/** Both keepers renew a token in the last six hours of its life. */
export const TOKEN_REFRESH_WINDOW_MS = SELLER_TOKEN_REFRESH_WINDOW_MS

/**
 * How long the storefront's keepers go on renewing a session: seven days
 * from the password sign-in that started it (owner's answer 5,
 * docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md §10). Past that, a keeper stores no
 * token: none that is still valid after sign-in plus seven days.
 *
 * A rule for these keepers, not a limit on the session: see "what the
 * seven-day renewal limit is, and is not" at the top of this file.
 */
export const KEEPER_RENEWAL_LIMIT_MS = 7 * 24 * 60 * 60 * 1000

/**
 * When a session started, as its since-cookie holds it:
 * `<sign-in token's iat, in seconds>.<auth_identity_id>`.
 *
 * Written once, by the code that has just been handed a token for a password
 * (`login`, `signup`, `sellerLogin`, the seller step-up), from that token. A
 * keeper only reads it. The login is in the value so that a since-cookie is
 * never read for a session of another login.
 */
export type SessionSince = {
  /** Epoch milliseconds. */
  since: number
  auth_identity_id: string
}

const SINCE_PATTERN = /^([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{1,128})$/

/** The since-cookie value for a token just issued for a password, or null when the token cannot give one. */
export function formatSessionSince(
  token: string | null | undefined
): string | null {
  const claims = readTokenClaims(token)
  if (!claims || claims.issued_at === null || !claims.auth_identity_id) return null
  const value = `${claims.issued_at / 1000}.${claims.auth_identity_id}`
  return SINCE_PATTERN.test(value) ? value : null
}

/** Strict: anything but the exact shape `formatSessionSince` writes is null. */
export function parseSessionSince(
  value: string | null | undefined
): SessionSince | null {
  if (typeof value !== "string") return null
  const match = SINCE_PATTERN.exec(value)
  if (!match) return null
  return { since: Number(match[1]) * 1000, auth_identity_id: match[2] }
}

export type SessionActorType = "customer" | "seller"

/** Why a keeper does not ask for a new token. */
export type RefreshRefusal =
  /** No token, or one that does not decode. */
  | "no_token"
  /** Not this session's kind of token, or it names no actor, login, `iat` or `exp`. */
  | "unusable_token"
  /** Past its `exp`: that needs a sign-in, not a refresh. */
  | "expired"
  /** More than the refresh window left. */
  | "not_due"
  /** No since-cookie: when the session started is unknown, so it is not renewed. */
  | "no_since"
  /** A since-cookie that is malformed, in the future, or later than the token it is read for. */
  | "since_invalid"
  /** A since-cookie written for another login. */
  | "since_other_login"
  /** A token minted now would still be valid after sign-in plus seven days. */
  | "past_renewal_limit"

export type RefreshDecision =
  | { refresh: true; /** Epoch milliseconds: sign-in plus seven days. A keeper stores no token valid after it. */ renew_until: number }
  | { refresh: false; reason: RefreshRefusal }

/**
 * Whether a keeper may ask the backend for a new token, decided from the
 * current token, the since-cookie and the time. Every doubt is a refusal:
 * the answer is `refresh: true` only when the session's start is known, is
 * this login's, is not later than the token or the clock, and a token minted
 * now would end by sign-in plus seven days.
 */
export function decideRefresh(input: {
  token: string | null | undefined
  /** The since-cookie's raw value. */
  since: string | null | undefined
  actorType: SessionActorType
  now: number
}): RefreshDecision {
  const { now } = input
  const refuse = (reason: RefreshRefusal): RefreshDecision => ({ refresh: false, reason })

  const claims = readTokenClaims(input.token)
  if (!claims) return refuse("no_token")
  if (
    claims.actor_type !== input.actorType ||
    !claims.actor_id ||
    !claims.auth_identity_id ||
    claims.expires_at === null ||
    claims.issued_at === null ||
    claims.expires_at <= claims.issued_at
  ) {
    return refuse("unusable_token")
  }
  if (now >= claims.expires_at) return refuse("expired")
  if (claims.expires_at - now > TOKEN_REFRESH_WINDOW_MS) return refuse("not_due")

  if (input.since === null || input.since === undefined || input.since === "") {
    return refuse("no_since")
  }
  const since = parseSessionSince(input.since)
  if (!since) return refuse("since_invalid")
  if (since.auth_identity_id !== claims.auth_identity_id) return refuse("since_other_login")
  // A start in the future, or after the token it is read for was issued, is
  // not this session's start.
  if (since.since > now || since.since > claims.issued_at) return refuse("since_invalid")

  // Measured from the sign-in, never from this token's own `iat`, which
  // moves with every refresh. A token minted now lives as long as this one
  // did; if that would end after sign-in plus seven days, the call is not
  // made (it would also spend the sign-in limit every visitor shares, SD-58).
  const renewUntil = since.since + KEEPER_RENEWAL_LIMIT_MS
  const lifetime = claims.expires_at - claims.issued_at
  if (now + lifetime > renewUntil) return refuse("past_renewal_limit")

  return { refresh: true, renew_until: renewUntil }
}

/** Why a token the backend answered a refresh with is thrown away. */
export type RefreshedTokenRefusal =
  | "unreadable"
  | "wrong_actor_type"
  /** It names another login than the token that asked. */
  | "different_login"
  /** It names no actor: the login no longer has this role (SD-126's rule). */
  | "unregistered"
  | "no_expiry"
  | "already_expired"
  /** It would still be valid after sign-in plus seven days. */
  | "outlives_renewal_limit"

/**
 * Whether a token the backend answered `POST /auth/token/refresh` with may
 * replace the current one. Decided from the new token before it is stored
 * (SD-126): the same login, an actor, the same kind of session, and an `exp`
 * no later than sign-in plus seven days. That last check reads the token
 * actually issued, not an estimate of it.
 */
export function acceptRefreshedToken(input: {
  current: string | null | undefined
  refreshed: string | null | undefined
  actorType: SessionActorType
  /** `renew_until` from `decideRefresh`. */
  renewUntil: number
  now: number
}): { accept: true } | { accept: false; reason: RefreshedTokenRefusal } {
  const refuse = (reason: RefreshedTokenRefusal) => ({ accept: false as const, reason })
  const refreshed = readTokenClaims(input.refreshed)
  if (!refreshed) return refuse("unreadable")
  if (refreshed.actor_type !== input.actorType) return refuse("wrong_actor_type")
  if (!sameLogin(readTokenClaims(input.current), refreshed)) return refuse("different_login")
  if (!refreshed.actor_id) return refuse("unregistered")
  if (refreshed.expires_at === null) return refuse("no_expiry")
  if (refreshed.expires_at <= input.now) return refuse("already_expired")
  if (refreshed.expires_at > input.renewUntil) return refuse("outlives_renewal_limit")
  return { accept: true }
}
