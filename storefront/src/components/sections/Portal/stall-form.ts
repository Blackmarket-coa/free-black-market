/**
 * The little the stall forms need of what was submitted, and where focus
 * goes after an attempt.
 *
 * Both forms are React form actions (`<form action={fn}>`), never a form
 * with a URL. React serves such a form with `action="javascript:throw ..."`,
 * so a submit made before the page's JavaScript has run is not sent anywhere
 * by the browser: React's inline script holds it and replays it once the
 * page is ready, and with JavaScript off it goes nowhere. A plain
 * `<form onSubmit>` falls back to a GET on the page's own URL, which put the
 * password in the address bar, the history and any proxy's log (measured in
 * review).
 */

/** What is in a field of the submitted form, exactly as typed; empty when absent. */
export const fieldOf = (formData: FormData, name: string): string => {
  const value = formData.get(name)
  return typeof value === "string" ? value : ""
}

/** Something that can take focus: an element, or a stand-in for one in a spec. */
export type Focusable = { focus: () => void } | null

/** Focus `target` if it is there. */
export const focusOn = (target: Focusable): void => {
  target?.focus()
}
