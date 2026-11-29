import { sanitizeInput } from "../seller-approval-service"

/** The function as it was before the tag removal was made to repeat. */
function onePass(input: string | undefined | null): string {
  if (!input) return ""
  return input
    .replace(/<[^>]*>/g, "")
    .replace(/[<>]/g, "")
    .trim()
}

describe("sanitizeInput", () => {
  it("removes tags, then any angle bracket left, and trims", () => {
    expect(sanitizeInput("  <b>Pat's</b> Pickles  ")).toBe("Pat's Pickles")
    expect(sanitizeInput("a < b and c > d")).toBe("a  d")
    expect(sanitizeInput("1 < 2")).toBe("1  2")
    expect(sanitizeInput(null)).toBe("")
    expect(sanitizeInput(undefined)).toBe("")
    expect(sanitizeInput("")).toBe("")
  })

  const nested = [
    "<<script>script>alert(1)</script>",
    "<scr<script>ipt>alert(1)</scr</script>ipt>",
    "<<<b>>>bold<<</b>>>",
    "<a<b<c>d>e>f",
    "<img src=x onerror=alert(1)//",
    "><script>alert(1)</script><",
    "<<a>script>x",
    "<!--<script>-->alert(1)",
    "text <unclosed and > stray",
  ]

  it.each(nested)("leaves no angle bracket in %j", (input) => {
    const out = sanitizeInput(input)
    expect(out).not.toMatch(/[<>]/)
  })

  it.each(nested)("answers what one pass answered for %j", (input) => {
    expect(sanitizeInput(input)).toBe(onePass(input))
  })

  it("answers what one pass answered for every string of brackets and letters up to six long", () => {
    const alphabet = ["<", ">", "a", "/"]
    let checked = 0
    const walk = (prefix: string, depth: number) => {
      expect(sanitizeInput(prefix)).toBe(onePass(prefix))
      checked += 1
      if (depth === 0) return
      for (const ch of alphabet) walk(prefix + ch, depth - 1)
    }
    walk("", 6)
    expect(checked).toBe(5461)
  })
})
