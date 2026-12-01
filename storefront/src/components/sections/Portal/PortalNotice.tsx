import { cn } from "@/lib/utils"

export type PortalNoticeTone = "info" | "error" | "success"

/**
 * A notice above or inside a portal card: what happened, in a sentence, and
 * what to do next. An error is announced as an alert; anything else as a
 * status, so a screen reader is not interrupted for good news.
 */
export const PortalNotice = ({
  tone,
  children,
  className,
  testId,
  id,
  focusRef,
}: {
  tone: PortalNoticeTone
  children: React.ReactNode
  className?: string
  testId?: string
  /** For a field's `aria-describedby`. */
  id?: string
  /** Set when a page moves focus here after a failure; the notice then takes focus without joining the tab order. */
  focusRef?: React.Ref<HTMLDivElement>
}) => (
  <div
    ref={focusRef}
    id={id}
    tabIndex={focusRef ? -1 : undefined}
    role={tone === "error" ? "alert" : "status"}
    data-notice={tone}
    data-testid={testId}
    className={cn(
      "border rounded-sm px-4 py-3 label-md",
      tone === "error" && "border-negative bg-negative-secondary text-negative",
      tone === "success" && "border-positive bg-positive-secondary text-positive",
      tone === "info" && "bg-component-secondary text-primary",
      className
    )}
  >
    {children}
  </div>
)
