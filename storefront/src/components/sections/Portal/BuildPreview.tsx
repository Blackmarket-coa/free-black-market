import { capabilityLabel, featureLabels, playbookLabel, UNAVAILABLE_SENTENCES } from "@/lib/portal/presentation"
import type { PortalDecision } from "@/lib/portal/types"

/**
 * A build's decision as the backend computed it (contract §7): what the
 * portal puts first, in order, the kind of stall and its starting tools when
 * the member sells, the reasons in the backend's own words, and what comes
 * later. The storefront computes none of it (plan §4: no third copy of the
 * recommender).
 */
export const BuildPreview = ({ decision }: { decision: PortalDecision }) => {
  const stall = decision.stall
  return (
    <div className="flex flex-col gap-4" data-testid="build-preview">
      <section className="flex flex-col gap-2">
        <h3 className="label-lg">Your portal puts these first</h3>
        <ol className="list-decimal pl-6 flex flex-col gap-1" data-testid="preview-destinations">
          {decision.destinations.map((id) => (
            <li key={id} data-capability={id} className="label-md">
              {capabilityLabel(id)}
            </li>
          ))}
        </ol>
      </section>

      {stall ? (
        <section className="flex flex-col gap-1" data-testid="preview-stall">
          <h3 className="label-lg">Your stall: {playbookLabel(stall.playbook)}</h3>
          <p className="label-md text-secondary">
            {stall.overridden
              ? `Your choice. From what you have, ${playbookLabel(stall.recommended_playbook)} was suggested.`
              : "Suggested from what you have."}
          </p>
          {stall.feature_keys.length > 0 ? (
            <p className="label-md text-secondary">
              Once an organizer approves it, it starts with: {featureLabels(stall.feature_keys).join(", ")}.
            </p>
          ) : null}
        </section>
      ) : null}

      {decision.reasons.length > 0 ? (
        <section className="flex flex-col gap-1">
          <h3 className="label-lg">Why</h3>
          <ul className="flex flex-col gap-1" data-testid="preview-reasons">
            {decision.reasons.map((reason) => (
              <li key={reason.code} className="label-md text-secondary">
                {reason.text}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {decision.later.length > 0 ? (
        <section className="flex flex-col gap-1">
          <h3 className="label-lg">Coming later</h3>
          <ul className="flex flex-col gap-1">
            {decision.later.map((id) => (
              <li key={id} className="label-md text-secondary">
                {capabilityLabel(id)}. {UNAVAILABLE_SENTENCES.later}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  )
}
