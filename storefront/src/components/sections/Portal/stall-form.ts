/**
 * The little the stall forms need of the form element they were submitted
 * from: a field's value, and emptying the password field.
 *
 * Typed structurally, so a spec can hand in a stand-in form; in the browser
 * it is the real `HTMLFormElement`.
 */
export type FormLike = {
  elements: { namedItem(name: string): unknown }
}

const fieldOf = (form: FormLike, name: string): { value: string } | null => {
  const field = form.elements.namedItem(name)
  return field && typeof (field as { value?: unknown }).value === "string" ? (field as { value: string }) : null
}

/** What is in a field, exactly as typed. */
export const readField = (form: FormLike, name: string): string => fieldOf(form, name)?.value ?? ""

/** Empty the password field, so what was typed does not stay in the page once it has been sent. */
export const clearPassword = (form: FormLike): void => {
  const field = fieldOf(form, "password")
  if (field) field.value = ""
}
