import { toast as uiToast } from "@medusajs/ui"

/**
 * The storefront's toasts, drawn by the one Toaster on the page: the layout's
 * `<Toaster>` from `@medusajs/ui` (app/layout.tsx).
 *
 * Sent through `@medusajs/ui`'s own `toast`, because that is the only way to
 * reach that Toaster. Two copies of sonner are installed, the storefront's
 * own (2.0.7) and the one `@medusajs/ui` depends on (1.7.4); each keeps its
 * own list of toasts, and a Toaster draws only its own copy's. This helper
 * used to call the storefront's sonner, so nothing drew any toast it sent
 * (measured in a browser: the bug report form's error toast never appeared).
 * `@medusajs/ui`'s toast draws its own card, with an icon for each variant,
 * so the colour classes this helper used to pass are gone with it.
 */

type ToastInput = { description?: string; title: string }

/**
 * How long an error stays, in milliseconds. Sonner's default, 4000, gave a
 * title and a sentence about 4.5 seconds (measured in review), short for
 * reading why something failed. The others keep the default.
 */
export const ERROR_TOAST_DURATION = 8000

export const toast = {
  info: ({ description, title }: ToastInput) => {
    uiToast.info(title, { description })
  },
  success: ({ description, title }: ToastInput) => {
    uiToast.success(title, { description })
  },
  error: ({ description, title }: ToastInput) => {
    uiToast.error(title, { description, duration: ERROR_TOAST_DURATION })
  },
}
