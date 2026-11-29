import type { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { COTTAGE_FOOD_MODULE, type JurisdictionCodeChange } from "../modules/cottage-food"
import type CottageFoodModuleService from "../modules/cottage-food/service"
import { APPLY_OR_DRY_RUN, parseScriptArgs } from "../shared/exec-args"

/**
 * Give the cottage-food profiles saved before `jurisdiction_code` existed the
 * code their `state_code` reads as (Plates pilot, Phase 4;
 * `CottageFoodModuleService.backfillJurisdictionCodes`).
 *
 *     npx medusa exec ./src/scripts/backfill-cottage-food-jurisdiction.ts
 *     npx medusa exec ./src/scripts/backfill-cottage-food-jurisdiction.ts apply
 *
 * The first is a dry run: it writes nothing and lists, for every profile whose
 * stored code is not what its state reads as, what it would set. Writing needs
 * the word `apply`; `dry-run` says the default out loud; anything else is
 * refused before anything is read (`shared/exec-args.ts`).
 *
 * READ THE DRY RUN BEFORE `apply`. Each line shows the seller's own text
 * beside the code it would get (`state_code "ok": null -> US-OK`), and the
 * reading is literal: any two letters that are a postal code read as that
 * state, in any case, so a seller who typed "ok", "in", "me" or "la" into the
 * State field reads as Oklahoma, Indiana, Maine or Louisiana; "Georgia" is
 * the state, and "Washington" is the state, never DC
 * (`modules/cottage-food/__tests__/jurisdiction.unit.spec.ts` holds the
 * list). A line that looks wrong is the seller's text to look at, not a
 * reason to edit the code by hand: the next save of that profile derives it
 * again from whatever the state then says.
 *
 * It sets `jurisdiction_code` and nothing else: `state_code` stays exactly as
 * the seller typed it. A state that does not read as one of the fifty states
 * or DC (a county, a territory, another country, a misspelling) keeps a null
 * code and is listed, so someone can look at it; that is not a failure. A
 * second run writes nothing. Run it after the migration that adds the column
 * (`Migration20261129AddCottageFoodProfileJurisdictionCode`); the migration
 * writes no row itself. Until it runs, an older profile reads null until its
 * seller next saves it with a state named, which derives the code on the
 * spot. Null stops nothing: no sale, listing or profile save depends on what
 * this column holds.
 */
const shown = (state: string | null): string => (state === null ? "null" : JSON.stringify(state.slice(0, 80)))

const line = (change: JurisdictionCodeChange): string =>
  `profile ${change.id} (seller ${change.seller_id}) state_code ${shown(change.state_code)}: ` +
  `${change.from ?? "null"} -> ${change.to ?? "null"}`

export default async function run({ container, args }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const tag = "[backfill-cottage-food-jurisdiction]"
  const parsed = parseScriptArgs(args, APPLY_OR_DRY_RUN)
  if (!parsed.ok) {
    // Thrown, so `medusa exec` exits non-zero: nothing was read or written.
    logger.error(`${tag} refused: ${parsed.message}`)
    throw new Error(`backfill-cottage-food-jurisdiction refused: ${parsed.message}`)
  }
  const apply = parsed.flags.has("apply")
  const service = container.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const summary = await service.backfillJurisdictionCodes({ apply })

  for (const change of apply ? summary.written : summary.would_write) {
    logger.info(`${tag} ${apply ? "set" : "would set"} ${line(change)}`)
  }
  for (const change of summary.skipped) {
    logger.warn(`${tag} not set, the profile changed after it was read (run again to see what is left): ${line(change)}`)
  }
  for (const row of summary.unparseable) {
    logger.info(
      `${tag} no code: profile ${row.id} (seller ${row.seller_id}) state_code ${shown(row.state_code)} does not read as a US state`
    )
  }
  logger.info(
    `${tag}${apply ? "" : " (dry run: nothing written; add `apply` to write)"} ` +
      `scanned=${summary.scanned} ` +
      `${apply ? "set" : "would_set"}=${apply ? summary.written.length : summary.would_write.length} ` +
      `skipped=${summary.skipped.length} unchanged=${summary.unchanged} no_code=${summary.unparseable.length}`
  )
}
