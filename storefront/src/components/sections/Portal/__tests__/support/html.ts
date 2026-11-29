import type { ReactElement, ReactNode } from "react"

/**
 * Reading what a component rendered, for the portal's specs. Each scans the
 * markup once, with a loop: no regular expression strips tags and no entity
 * is decoded twice.
 */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'", "#39": "'", nbsp: " " }

/** Tags that start a new line of text; any other (a span, a link) runs on with the words around it. */
const INLINE = new Set(["a", "span", "strong", "em", "b", "i", "small"])

/** The text a reader sees: every tag dropped, the entities React writes decoded once, spaces collapsed. */
export function textOf(html: string): string {
  let out = ""
  let tag: string | null = null
  for (let i = 0; i < html.length; i++) {
    const c = html[i]
    if (tag !== null) {
      if (c === ">") {
        let name = tag.trim()
        if (name.startsWith("/")) name = name.slice(1)
        name = name.split(" ")[0].replace("/", "").toLowerCase()
        if (!INLINE.has(name)) out += " "
        tag = null
      } else {
        tag += c
      }
      continue
    }
    if (c === "<") {
      tag = ""
      continue
    }
    if (c === "&") {
      const end = html.indexOf(";", i)
      const name = end === -1 ? "" : html.slice(i + 1, end)
      if (name in ENTITIES) {
        out += ENTITIES[name]
        i = end
        continue
      }
    }
    out += c
  }
  return out.split(/\s+/).filter(Boolean).join(" ")
}

/** Every value of one attribute, in the order it appears. */
export function attributeValues(html: string, name: string): string[] {
  const values: string[] = []
  const marker = ` ${name}="`
  let at = html.indexOf(marker)
  while (at !== -1) {
    const start = at + marker.length
    const end = html.indexOf('"', start)
    values.push(html.slice(start, end))
    at = html.indexOf(marker, end)
  }
  return values
}

/** The markup of the first element that carries `attribute="value"`, through its closing tag. */
export function elementWith(html: string, attribute: string, value: string): string | null {
  const at = html.indexOf(` ${attribute}="${value}"`)
  if (at === -1) return null
  const open = html.lastIndexOf("<", at)
  const tag = html.slice(open + 1, html.indexOf(" ", open))
  // Count nested tags of the same name to find this one's end.
  let depth = 0
  let i = open
  while (i < html.length) {
    const nextOpen = html.indexOf(`<${tag}`, i + 1)
    const nextClose = html.indexOf(`</${tag}>`, i + 1)
    if (nextClose === -1) return html.slice(open)
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++
      i = nextOpen
      continue
    }
    if (depth === 0) return html.slice(open, nextClose + tag.length + 3)
    depth--
    i = nextClose
  }
  return html.slice(open)
}

/** Every element in a tree, without rendering function components. */
export function elements(node: ReactNode): ReactElement[] {
  if (!node || typeof node !== "object") return []
  if (Array.isArray(node)) return node.flatMap(elements)
  const element = node as ReactElement<{ children?: ReactNode }>
  return [element, ...elements(element.props?.children)]
}
