import { describe, expect, it } from "vitest"

import {
  DAY,
  HOUR,
  NOW,
  customerToken,
  makeToken,
  sellerToken,
  sinceFor,
} from "@/lib/data/__tests__/support/portal-harness"
import {
  KEEPER_RENEWAL_LIMIT_MS,
  TOKEN_REFRESH_WINDOW_MS,
  acceptRefreshedToken,
  decideRefresh,
  formatSessionSince,
  parseSessionSince,
  readTokenClaims,
  sameLogin,
  sellerSessionState,
  type SessionActorType,
} from "../seller-token"

/**
 * The claims both sessions read, the same-login check, and when the
 * storefront's keepers stop renewing a session: seven days after its sign-in
 * (docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md §3, owner's answer 5).
 *
 * That seven days is what these keepers do, not a limit on a session: the
 * since-cookie is unsigned and the backend renews any valid token. The last
 * block shows it: an unedited session stops at seven days, and one whose
 * since-cookie is moved to its current token's issue time never does.
 *
 * Everything here is pure: the clock is an argument. The cookie and network
 * sides are pinned in lib/data/__tests__/{session,vendor-auth,customer-portal-session}.test.ts.
 */

const SECOND = 1000
const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"

const tokenOf = (actorType: SessionActorType) =>
  actorType === "customer" ? customerToken : sellerToken
const actorOf = (actorType: SessionActorType) =>
  actorType === "customer" ? "cus_01" : "mem_01"

describe("readTokenClaims", () => {
  it("reads the actor, the login and both times, in milliseconds", () => {
    const token = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW, expiresAt: NOW + DAY })
    expect(readTokenClaims(token)).toEqual({
      actor_id: "cus_01",
      actor_type: "customer",
      auth_identity_id: LOGIN_A,
      issued_at: NOW,
      expires_at: NOW + DAY,
    })
  })

  it("reads Medusa's empty actor, an empty login and a missing claim as null, never as a value", () => {
    const unregistered = sellerToken({ login: LOGIN_A, issuedAt: NOW })
    expect(readTokenClaims(unregistered)?.actor_id).toBeNull()
    expect(readTokenClaims(makeToken({ auth_identity_id: "" }))?.auth_identity_id).toBeNull()
    expect(readTokenClaims(makeToken({}))).toEqual({
      actor_id: null,
      actor_type: null,
      auth_identity_id: null,
      issued_at: null,
      expires_at: null,
    })
  })

  it("does not take a claim of the wrong type", () => {
    const claims = readTokenClaims(
      makeToken({ actor_id: 7, actor_type: ["seller"], auth_identity_id: { id: LOGIN_A }, iat: "1", exp: -5 })
    )
    expect(claims).toEqual({
      actor_id: null,
      actor_type: null,
      auth_identity_id: null,
      issued_at: null,
      expires_at: null,
    })
  })

  it("is null for a token that does not decode", () => {
    for (const token of [null, undefined, "", "not-a-jwt", "a.!!!.c"]) {
      expect(readTokenClaims(token)).toBeNull()
    }
  })
})

describe("sameLogin", () => {
  const customer = readTokenClaims(customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW }))

  it("is the login, not the actor: a customer and a seller token of one login match", () => {
    const seller = readTokenClaims(sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW }))
    expect(sameLogin(customer, seller)).toBe(true)
    expect(sameLogin(seller, customer)).toBe(true)
  })

  it("refuses two logins even when every other claim is the same", () => {
    // The same actor id under another login: comparing the actor would call
    // these one person.
    const other = readTokenClaims(customerToken({ login: LOGIN_B, actor: "cus_01", issuedAt: NOW }))
    expect(sameLogin(customer, other)).toBe(false)
    expect(sameLogin(other, customer)).toBe(false)
  })

  it("is false when either side names no login: nothing is the same login as nothing", () => {
    const nameless = readTokenClaims(makeToken({ actor_id: "cus_01", actor_type: "customer" }))
    const empty = readTokenClaims(makeToken({ actor_id: "cus_01", auth_identity_id: "" }))
    expect(sameLogin(customer, nameless)).toBe(false)
    expect(sameLogin(nameless, customer)).toBe(false)
    expect(sameLogin(nameless, nameless)).toBe(false)
    expect(sameLogin(empty, empty)).toBe(false)
    expect(sameLogin(customer, null)).toBe(false)
    expect(sameLogin(null, customer)).toBe(false)
    expect(sameLogin(null, null)).toBe(false)
    expect(sameLogin(undefined, undefined)).toBe(false)
  })
})

describe("sellerSessionState", () => {
  const customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
  const ownSeller = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR })
  const otherSeller = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR })

  it("same_login: a live seller token of the login the customer token names", () => {
    expect(sellerSessionState(customer, ownSeller, NOW)).toBe("same_login")
  })

  it("other_login: a live seller token of any other login", () => {
    expect(sellerSessionState(customer, otherSeller, NOW)).toBe("other_login")
  })

  it("other_login, never same_login, when the customer token cannot say who it is", () => {
    for (const unreadable of [undefined, null, "", "garbage", makeToken({ actor_type: "customer" })]) {
      expect(sellerSessionState(unreadable, ownSeller, NOW)).toBe("other_login")
    }
  })

  it("other_login when the customer cookie holds a token that is not a customer's", () => {
    // The same login's seller token, put where the customer token goes.
    expect(sellerSessionState(ownSeller, ownSeller, NOW)).toBe("other_login")
  })

  it("none without a seller token, or with one that names no seller", () => {
    expect(sellerSessionState(customer, undefined, NOW)).toBe("none")
    expect(sellerSessionState(customer, "garbage", NOW)).toBe("none")
    // Unregistered: Medusa's "" actor.
    expect(sellerSessionState(customer, sellerToken({ login: LOGIN_A, issuedAt: NOW }), NOW)).toBe("none")
    // A customer token in the seller cookie.
    expect(sellerSessionState(customer, customer, NOW)).toBe("none")
  })

  it("none from the second the seller token expires", () => {
    const expiring = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - DAY, expiresAt: NOW })
    expect(sellerSessionState(customer, expiring, NOW - SECOND)).toBe("same_login")
    expect(sellerSessionState(customer, expiring, NOW)).toBe("none")
    const othersExpiring = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - DAY, expiresAt: NOW })
    expect(sellerSessionState(customer, othersExpiring, NOW - SECOND)).toBe("other_login")
    expect(sellerSessionState(customer, othersExpiring, NOW)).toBe("none")
  })
})

describe("the since-cookie's value", () => {
  it("is the sign-in token's iat and its login, and reads back", () => {
    const token = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    const value = formatSessionSince(token)
    expect(value).toBe(`${NOW / 1000}.${LOGIN_A}`)
    expect(parseSessionSince(value)).toEqual({ since: NOW, auth_identity_id: LOGIN_A })
    expect(sinceFor(LOGIN_A, NOW)).toBe(value)
  })

  it("is not written from a token that cannot say when or for whom it was issued", () => {
    expect(formatSessionSince(null)).toBeNull()
    expect(formatSessionSince("garbage")).toBeNull()
    expect(formatSessionSince(makeToken({ auth_identity_id: LOGIN_A }))).toBeNull()
    expect(formatSessionSince(makeToken({ iat: NOW / 1000 }))).toBeNull()
    expect(formatSessionSince(makeToken({ iat: NOW / 1000 + 0.5, auth_identity_id: LOGIN_A }))).toBeNull()
    // A login that could not be read back unambiguously.
    expect(formatSessionSince(makeToken({ iat: NOW / 1000, auth_identity_id: "a.b" }))).toBeNull()
    expect(formatSessionSince(makeToken({ iat: NOW / 1000, auth_identity_id: "a b" }))).toBeNull()
  })

  it("parses nothing but the exact shape", () => {
    const seconds = NOW / 1000
    for (const value of [
      undefined,
      null,
      "",
      " ",
      "abc",
      `${seconds}`,
      `${seconds}.`,
      `.${LOGIN_A}`,
      `0.${LOGIN_A}`,
      `0${seconds}.${LOGIN_A}`,
      `-${seconds}.${LOGIN_A}`,
      `+${seconds}.${LOGIN_A}`,
      `1e9.${LOGIN_A}`,
      `${seconds}.5.${LOGIN_A}`,
      ` ${seconds}.${LOGIN_A}`,
      `${seconds}.${LOGIN_A} `,
      `${seconds}.${LOGIN_A}.extra`,
      `${seconds}.auth id`,
      `${seconds}${LOGIN_A}`,
      `${seconds}0000.${LOGIN_A}`.replace(/^\d+/, "1".repeat(13)),
      JSON.stringify({ since: seconds, auth_identity_id: LOGIN_A }),
      `${seconds}.${"a".repeat(129)}`,
    ]) {
      expect({ value, parsed: parseSessionSince(value) }).toEqual({ value, parsed: null })
    }
  })
})

describe.each(["customer", "seller"] as const)("decideRefresh for the %s session", (actorType) => {
  const make = tokenOf(actorType)
  const actor = actorOf(actorType)

  /** A session that signed in at `signedInAt`, holding a token issued `age` ago with a day's life. */
  const session = (input: { signedInAt: number; issuedAt: number; expiresAt?: number; login?: string }) => ({
    token: make({ login: input.login ?? LOGIN_A, actor, issuedAt: input.issuedAt, expiresAt: input.expiresAt }),
    since: sinceFor(input.login ?? LOGIN_A, input.signedInAt),
    actorType,
  })

  // In its refresh window: issued 20 hours ago, 4 hours left.
  const due = session({ signedInAt: NOW - 20 * HOUR, issuedAt: NOW - 20 * HOUR })

  it("refreshes a token in its last six hours, and says until when the keeper renews", () => {
    expect(decideRefresh({ ...due, now: NOW })).toEqual({
      refresh: true,
      renew_until: NOW - 20 * HOUR + KEEPER_RENEWAL_LIMIT_MS,
    })
    expect(KEEPER_RENEWAL_LIMIT_MS).toBe(7 * DAY)
    expect(TOKEN_REFRESH_WINDOW_MS).toBe(6 * HOUR)
  })

  it("the window: not one second before the last six hours, and from then on", () => {
    const fresh = session({ signedInAt: NOW - HOUR, issuedAt: NOW - HOUR, expiresAt: NOW + 6 * HOUR + SECOND })
    expect(decideRefresh({ ...fresh, now: NOW })).toEqual({ refresh: false, reason: "not_due" })
    expect(decideRefresh({ ...fresh, now: NOW + SECOND })).toMatchObject({ refresh: true })
  })

  it("does not refresh a token at or past its expiry: that needs a sign-in", () => {
    const ending = session({ signedInAt: NOW - DAY, issuedAt: NOW - DAY, expiresAt: NOW })
    expect(decideRefresh({ ...ending, now: NOW - SECOND })).toMatchObject({ refresh: true })
    expect(decideRefresh({ ...ending, now: NOW })).toEqual({ refresh: false, reason: "expired" })
    expect(decideRefresh({ ...ending, now: NOW + DAY })).toEqual({ refresh: false, reason: "expired" })
  })

  it("does not refresh without a readable token", () => {
    for (const token of [undefined, null, "", "garbage"]) {
      expect(decideRefresh({ ...due, token, now: NOW })).toEqual({ refresh: false, reason: "no_token" })
    }
  })

  it("does not refresh a token that is not this session's, or that is missing a claim it decides from", () => {
    const base = { auth_identity_id: LOGIN_A, actor_id: actor, actor_type: actorType, iat: (NOW - 20 * HOUR) / 1000, exp: (NOW + 4 * HOUR) / 1000 }
    // The fixture itself is refreshable, so each case below fails for its own change.
    expect(decideRefresh({ ...due, token: makeToken(base), now: NOW })).toMatchObject({ refresh: true })

    const otherType = actorType === "customer" ? "seller" : "customer"
    for (const change of [
      { actor_type: otherType },
      { actor_type: undefined },
      { actor_id: "" },
      { auth_identity_id: "" },
      { exp: undefined },
      { iat: undefined },
      // A lifetime of nothing, or less.
      { iat: (NOW + 4 * HOUR) / 1000 },
      { iat: (NOW + 5 * HOUR) / 1000 },
    ]) {
      expect({
        change,
        decision: decideRefresh({ ...due, token: makeToken({ ...base, ...change }), now: NOW }),
      }).toEqual({ change, decision: { refresh: false, reason: "unusable_token" } })
    }
  })

  it("a missing since-cookie is not a session that starts now: no refresh", () => {
    for (const since of [undefined, null, ""]) {
      expect(decideRefresh({ ...due, since, now: NOW })).toEqual({ refresh: false, reason: "no_since" })
    }
  })

  it("a malformed since-cookie: no refresh", () => {
    for (const since of ["now", "1", `${NOW}`, `${NOW / 1000}`, `${NOW / 1000}.`, `x.${LOGIN_A}`, `${NOW / 1000}.${LOGIN_A}.x`]) {
      expect({ since, decision: decideRefresh({ ...due, since, now: NOW }) }).toEqual({
        since,
        decision: { refresh: false, reason: "since_invalid" },
      })
    }
  })

  it("a since-cookie written for another login bounds nothing here: no refresh", () => {
    expect(
      decideRefresh({ ...due, since: sinceFor(LOGIN_B, NOW - 20 * HOUR), now: NOW })
    ).toEqual({ refresh: false, reason: "since_other_login" })
  })

  it("a since-cookie dated in the future: no refresh", () => {
    // The token is issued a moment ahead of this server's clock too, so the
    // cookie is not later than the token: only the clock refuses it.
    const ahead = session({ signedInAt: NOW + SECOND, issuedAt: NOW + 2 * SECOND, expiresAt: NOW + HOUR })
    expect(decideRefresh({ ...ahead, now: NOW })).toEqual({ refresh: false, reason: "since_invalid" })
    // The same session one second on, when its start is no longer ahead.
    expect(decideRefresh({ ...ahead, now: NOW + SECOND })).toMatchObject({ refresh: true })
    expect(
      decideRefresh({ ...due, since: sinceFor(LOGIN_A, NOW + 30 * DAY), now: NOW })
    ).toEqual({ refresh: false, reason: "since_invalid" })
  })

  it("a since-cookie later than the token it should bound: no refresh", () => {
    // Moved forward to after this token was issued, but not into the future.
    expect(
      decideRefresh({ ...due, since: sinceFor(LOGIN_A, NOW - 20 * HOUR + SECOND), now: NOW })
    ).toEqual({ refresh: false, reason: "since_invalid" })
    expect(
      decideRefresh({ ...due, since: sinceFor(LOGIN_A, NOW), now: NOW })
    ).toEqual({ refresh: false, reason: "since_invalid" })
  })

  describe("the seven-day renewal limit", () => {
    // Signed in exactly six days ago; the current token (a day's life) was
    // issued 20 hours ago. A token minted now would end exactly seven days
    // after the sign-in.
    const signedInAt = NOW - 6 * DAY
    const renewUntil = signedInAt + KEEPER_RENEWAL_LIMIT_MS
    const late = session({ signedInAt, issuedAt: NOW - 20 * HOUR })

    it("allows the last refresh whose token would end exactly at sign-in plus seven days", () => {
      expect(decideRefresh({ ...late, now: NOW })).toEqual({ refresh: true, renew_until: renewUntil })
      expect(decideRefresh({ ...late, now: NOW - SECOND })).toEqual({ refresh: true, renew_until: renewUntil })
    })

    it("refuses one second later: the new token would outlive it", () => {
      expect(decideRefresh({ ...late, now: NOW + SECOND })).toEqual({ refresh: false, reason: "past_renewal_limit" })
    })

    it("is measured from the sign-in, not from the current token's own issue time", () => {
      // The token was issued (by a refresh) 20 hours ago. Counted from there,
      // the limit would be six days away and this would refresh.
      const lateByAnHour = { ...late, now: NOW + HOUR }
      expect(decideRefresh(lateByAnHour)).toEqual({ refresh: false, reason: "past_renewal_limit" })
      // The same token and clock, with a session that really did start 20 hours ago.
      expect(
        decideRefresh({ ...lateByAnHour, since: sinceFor(LOGIN_A, NOW - 20 * HOUR) })
      ).toMatchObject({ refresh: true })
    })

    it("stays refused at seven days and long after", () => {
      for (const elapsed of [KEEPER_RENEWAL_LIMIT_MS - SECOND, KEEPER_RENEWAL_LIMIT_MS, KEEPER_RENEWAL_LIMIT_MS + SECOND, 30 * DAY]) {
        const at = signedInAt + elapsed
        const current = make({ login: LOGIN_A, actor, issuedAt: at - 20 * HOUR })
        expect({
          elapsed,
          decision: decideRefresh({ token: current, since: sinceFor(LOGIN_A, signedInAt), actorType, now: at }),
        }).toEqual({ elapsed, decision: { refresh: false, reason: "past_renewal_limit" } })
      }
    })

    it("a short-lived token may be refreshed nearer the seven days, and the keeper refuses one that would pass them", () => {
      // One hour of life: a token minted now ends an hour from now.
      const at = renewUntil - HOUR
      const short = make({ login: LOGIN_A, actor, issuedAt: at - 50 * 60 * SECOND, expiresAt: at + 10 * 60 * SECOND })
      const since = sinceFor(LOGIN_A, signedInAt)
      expect(decideRefresh({ token: short, since, actorType, now: at })).toEqual({ refresh: true, renew_until: renewUntil })
      expect(decideRefresh({ token: short, since, actorType, now: at + SECOND })).toEqual({ refresh: false, reason: "past_renewal_limit" })
    })
  })
})

describe.each(["customer", "seller"] as const)("acceptRefreshedToken for the %s session", (actorType) => {
  const make = tokenOf(actorType)
  const actor = actorOf(actorType)
  const renewUntil = NOW + DAY
  const current = make({ login: LOGIN_A, actor, issuedAt: NOW - 20 * HOUR })
  const check = (refreshed: string | null | undefined, over: { current?: string | null } = {}) =>
    acceptRefreshedToken({ current, refreshed, actorType, renewUntil, now: NOW, ...over })

  it("accepts the same login's token, of the same kind, that names an actor and ends by the limit", () => {
    expect(check(make({ login: LOGIN_A, actor, issuedAt: NOW, expiresAt: renewUntil - HOUR }))).toEqual({ accept: true })
    // The actor may change (a login relinked to its member); the login may not.
    expect(check(make({ login: LOGIN_A, actor: "another_actor", issuedAt: NOW, expiresAt: renewUntil - HOUR }))).toEqual({ accept: true })
  })

  it("the limit, to the second: a token ending exactly at it is kept, one ending a second later is not", () => {
    expect(check(make({ login: LOGIN_A, actor, issuedAt: NOW, expiresAt: renewUntil }))).toEqual({ accept: true })
    expect(check(make({ login: LOGIN_A, actor, issuedAt: NOW, expiresAt: renewUntil + SECOND }))).toEqual({
      accept: false,
      reason: "outlives_renewal_limit",
    })
    expect(check(make({ login: LOGIN_A, actor, issuedAt: NOW, expiresAt: renewUntil + 30 * DAY }))).toEqual({
      accept: false,
      reason: "outlives_renewal_limit",
    })
  })

  it("refuses a token for a different login, whatever else it says", () => {
    expect(check(make({ login: LOGIN_B, actor, issuedAt: NOW, expiresAt: renewUntil - HOUR }))).toEqual({
      accept: false,
      reason: "different_login",
    })
  })

  it("refuses when the token that asked cannot say which login it was", () => {
    const refreshed = make({ login: LOGIN_A, actor, issuedAt: NOW, expiresAt: renewUntil - HOUR })
    for (const unreadable of [null, "garbage", makeToken({ actor_id: actor, actor_type: actorType })]) {
      expect(check(refreshed, { current: unreadable })).toEqual({ accept: false, reason: "different_login" })
    }
  })

  it("refuses a token that names no actor: the login no longer has this role", () => {
    expect(check(make({ login: LOGIN_A, issuedAt: NOW, expiresAt: renewUntil - HOUR }))).toEqual({
      accept: false,
      reason: "unregistered",
    })
  })

  it("refuses the other session's kind of token", () => {
    const other = actorType === "customer" ? sellerToken : customerToken
    expect(check(other({ login: LOGIN_A, actor, issuedAt: NOW, expiresAt: renewUntil - HOUR }))).toEqual({
      accept: false,
      reason: "wrong_actor_type",
    })
  })

  it("refuses what it cannot read, a token with no expiry, and one already expired", () => {
    for (const refreshed of [null, undefined, "", "garbage"]) {
      expect(check(refreshed)).toEqual({ accept: false, reason: "unreadable" })
    }
    expect(
      check(makeToken({ actor_id: actor, actor_type: actorType, auth_identity_id: LOGIN_A, iat: NOW / 1000 }))
    ).toEqual({ accept: false, reason: "no_expiry" })
    expect(check(make({ login: LOGIN_A, actor, issuedAt: NOW - 2 * DAY, expiresAt: NOW }))).toEqual({
      accept: false,
      reason: "already_expired",
    })
  })
})

describe.each(["customer", "seller"] as const)("a %s session refreshed for as long as the keeper allows", (actorType) => {
  const make = tokenOf(actorType)
  const actor = actorOf(actorType)

  it.each([
    ["checked every hour", HOUR],
    ["checked every 37 minutes", 37 * 60 * SECOND],
    ["checked every 5 hours", 5 * HOUR],
  ])("a browser nobody has edited never holds a token valid past seven days from the sign-in (%s)", (_label, step) => {
    const signedInAt = NOW
    const renewUntil = signedInAt + KEEPER_RENEWAL_LIMIT_MS
    const since = sinceFor(LOGIN_A, signedInAt)
    let token = make({ login: LOGIN_A, actor, issuedAt: signedInAt })
    let refreshes = 0
    let latestExpiry = signedInAt + DAY

    for (let now = signedInAt; now <= signedInAt + 12 * DAY; now += step) {
      const decision = decideRefresh({ token, since, actorType, now })
      if (!decision.refresh) continue
      // The backend mints a token for a day from the moment it is asked.
      const minted = make({ login: LOGIN_A, actor, issuedAt: now })
      const verdict = acceptRefreshedToken({ current: token, refreshed: minted, actorType, renewUntil: decision.renew_until, now })
      expect(verdict).toEqual({ accept: true })
      token = minted
      refreshes += 1
      latestExpiry = now + DAY
    }

    // The loop did refresh, so the bound below is about a kept-alive session.
    expect(refreshes).toBeGreaterThanOrEqual(5)
    expect(latestExpiry).toBeLessThanOrEqual(renewUntil)
    // And it got most of the way there: the limit is not a day-one cutoff.
    expect(latestExpiry).toBeGreaterThan(signedInAt + 6 * DAY)
  })

  it("is not bound by it once the since-cookie is edited: moved to each new token's issue time, the keeper renews for a month", () => {
    // What the limit is not. The cookie is unsigned, so this is all it takes;
    // and a copied token needs no cookie at all, only the backend's refresh
    // route. Pinned so that nobody reads the seven days as a boundary.
    const signedInAt = NOW
    let token = make({ login: LOGIN_A, actor, issuedAt: signedInAt })
    let since = sinceFor(LOGIN_A, signedInAt)
    let latestExpiry = signedInAt + DAY

    for (let now = signedInAt; now <= signedInAt + 31 * DAY; now += HOUR) {
      const decision = decideRefresh({ token, since, actorType, now })
      if (!decision.refresh) continue
      const minted = make({ login: LOGIN_A, actor, issuedAt: now })
      expect(
        acceptRefreshedToken({ current: token, refreshed: minted, actorType, renewUntil: decision.renew_until, now })
      ).toEqual({ accept: true })
      token = minted
      latestExpiry = now + DAY
      // The edit: the cookie now says the session began with this token.
      since = sinceFor(LOGIN_A, now)
    }

    expect(latestExpiry).toBeGreaterThan(signedInAt + 30 * DAY)
  })
})
