/**
 * Words the seller registration route (`POST /auth/seller/register-request`,
 * backend/src/api/shared/seller-registration.ts) answers with, that the
 * storefront has to recognise rather than show.
 *
 * A COPY of the backend's constant, held to it by
 * lib/data/__tests__/portal.test.ts, which reads the backend's source.
 *
 * Pure data, outside lib/data/portal.ts because a `"use server"` module may
 * export only async functions.
 */

/**
 * The route's one 400 that is about the applicant: the stall name has no
 * Latin letter or digit, so it would make no web address
 * (backend/src/shared/store-handle.ts). Every other 400 the route answers is
 * its catch-all, which carries whatever an internal error said.
 */
export const STORE_NAME_NEEDS_LATIN =
  "A store name needs at least one Latin letter or digit, which the store's web address uses."
