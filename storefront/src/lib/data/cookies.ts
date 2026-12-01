import 'server-only';
import { cookies as nextCookies } from 'next/headers';

export const getAuthHeaders = async (): Promise<
  { Authorization: string } | null
> => {
  const cookies = await nextCookies();
  const token = cookies.get('_medusa_jwt')?.value;

  if (!token) {
    return null;
  }

  return { Authorization: `Bearer ${token}` };
};

/**
 * Raw customer token, for the code that must read its claims: the session
 * keeper (expiry, the login) and the same-login check against the seller
 * token. Never returned to a caller outside the server.
 */
export const getAuthToken = async (): Promise<string | undefined> => {
  const cookies = await nextCookies();
  return cookies.get('_medusa_jwt')?.value;
};

export const getCacheTag = async (
  tag: string
): Promise<string> => {
  try {
    const cookies = await nextCookies();
    const cacheId = cookies.get('_medusa_cache_id')?.value;

    if (!cacheId) {
      return '';
    }

    return `${tag}-${cacheId}`;
  } catch (error) {
    return '';
  }
};

export const getCacheOptions = async (
  tag: string
): Promise<{ tags: string[] } | {}> => {
  if (typeof window !== 'undefined') {
    return {};
  }

  const cacheTag = await getCacheTag(tag);

  if (!cacheTag) {
    return {};
  }

  return { tags: [`${cacheTag}`] };
};

export const setAuthToken = async (token: string) => {
  const cookies = await nextCookies();
  cookies.set('_medusa_jwt', token, {
    maxAge: 60 * 60 * 24 * 7,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  });
};

export const removeAuthToken = async () => {
  const cookies = await nextCookies();
  cookies.set('_medusa_jwt', '', {
    maxAge: -1,
  });
};

/**
 * Seller session for the in-app vendor surface.
 *
 * Deliberately a SEPARATE cookie from `_medusa_jwt`: the same WebView can
 * hold a shopper session and a seller session at once (a vendor is also a
 * person who shops), and the two tokens authorize very different things.
 * httpOnly is non-negotiable here — a seller bearer reaches payout-capable
 * vendor endpoints, so it must never be readable from page JS on a
 * remotely-loaded WebView page. Every seller call goes out from a server
 * action instead.
 */
const SELLER_JWT_COOKIE = '_fbm_seller_jwt';

export const getSellerAuthHeaders = async (): Promise<
  { Authorization: string } | null
> => {
  const cookies = await nextCookies();
  const token = cookies.get(SELLER_JWT_COOKIE)?.value;

  if (!token) {
    return null;
  }

  return { Authorization: `Bearer ${token}` };
};

/** Raw seller token, for the refresh path that must inspect expiry. */
export const getSellerToken = async (): Promise<string | undefined> => {
  const cookies = await nextCookies();
  return cookies.get(SELLER_JWT_COOKIE)?.value;
};

export const setSellerAuthToken = async (token: string) => {
  const cookies = await nextCookies();
  cookies.set(SELLER_JWT_COOKIE, token, {
    // Medusa issues seller JWTs with a 1-day lifetime; the cookie matches
    // so a stale cookie never outlives the token it carries.
    maxAge: 60 * 60 * 24,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
};

export const removeSellerAuthToken = async () => {
  const cookies = await nextCookies();
  cookies.set(SELLER_JWT_COOKIE, '', {
    maxAge: -1,
  });
};

/**
 * When each session started: what the keepers' seven-day renewal limit is
 * measured from (`KEEPER_RENEWAL_LIMIT_MS`, lib/helpers/seller-token.ts).
 *
 * One cookie per session, because the two start at different moments and can
 * belong to different logins: `_fbm_portal_since` for the customer session
 * (`_medusa_jwt`), `_fbm_seller_since` for the seller session
 * (`_fbm_seller_jwt`). One shared timestamp would let signing in again as a
 * shopper move the seller session's start.
 *
 * The value is `<sign-in token's iat>.<auth_identity_id>`
 * (`formatSessionSince`). It is written only where a token has just been
 * issued for a password, and only read by the keepers: a keeper that could
 * write it would turn "the cookie is missing" into "the session starts now".
 * With no cookie, or one that does not parse or names another login, a
 * session is simply not renewed.
 *
 * httpOnly like the tokens, and NOT signed: the storefront holds no secret to
 * sign with. A member who edits this cookie moves the limit, and the backend
 * renews any valid token whatever this says, so it limits only what the
 * storefront's own keepers do in a browser nobody has edited. It is not a
 * boundary on the session; that needs the backend (seller-token.ts says how).
 *
 * Seven days: after that the keepers have stopped and the cookie has nothing
 * left to allow.
 */
const PORTAL_SINCE_COOKIE = '_fbm_portal_since';
const SELLER_SINCE_COOKIE = '_fbm_seller_since';
const SINCE_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

const setSince = async (name: string, value: string) => {
  const cookies = await nextCookies();
  cookies.set(name, value, {
    maxAge: SINCE_MAX_AGE_SECONDS,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  });
};

const removeSince = async (name: string) => {
  const cookies = await nextCookies();
  cookies.set(name, '', {
    maxAge: -1,
  });
};

export const getPortalSince = async (): Promise<string | undefined> => {
  const cookies = await nextCookies();
  return cookies.get(PORTAL_SINCE_COOKIE)?.value;
};

export const setPortalSince = async (value: string) =>
  setSince(PORTAL_SINCE_COOKIE, value);

export const removePortalSince = async () => removeSince(PORTAL_SINCE_COOKIE);

export const getSellerSince = async (): Promise<string | undefined> => {
  const cookies = await nextCookies();
  return cookies.get(SELLER_SINCE_COOKIE)?.value;
};

export const setSellerSince = async (value: string) =>
  setSince(SELLER_SINCE_COOKIE, value);

export const removeSellerSince = async () => removeSince(SELLER_SINCE_COOKIE);

export const getCartId = async () => {
  const cookies = await nextCookies();
  return cookies.get('_medusa_cart_id')?.value;
};

export const setCartId = async (cartId: string) => {
  const cookies = await nextCookies();
  cookies.set('_medusa_cart_id', cartId, {
    maxAge: 60 * 60 * 24 * 7,
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
  });
};

export const removeCartId = async () => {
  const cookies = await nextCookies();
  cookies.set('_medusa_cart_id', '', {
    maxAge: -1,
  });
};


export const getStorefrontContext = async () => {
  const cookies = await nextCookies();
  return {
    organization_id: cookies.get('_fbm_org_id')?.value,
    storefront_id: cookies.get('_fbm_storefront_id')?.value,
  };
};

export const setStorefrontContext = async (ctx: { organization_id: string; storefront_id: string }) => {
  const cookies = await nextCookies();
  cookies.set('_fbm_org_id', ctx.organization_id, {
    maxAge: 60 * 60 * 24 * 30,
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
  });
  cookies.set('_fbm_storefront_id', ctx.storefront_id, {
    maxAge: 60 * 60 * 24 * 30,
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.NODE_ENV === 'production',
  });
};
