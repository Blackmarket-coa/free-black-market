import { Module } from "@medusajs/framework/utils"
import PortalBuildModuleService from "./service"

/**
 * The unified member portal's builds: one private survey draft per customer
 * and the immutable versions apply writes (docs/contracts/unified-portal-v1.md).
 *
 * Registered under this key; import it (CLAUDE.md rule 2), never type the
 * string. Named "portal", not "member": in backend code "member" is Mercur's
 * seller-team member (`mem_` ids), plan §0.
 */
export const PORTAL_BUILD_MODULE = "portalBuild"

export default Module(PORTAL_BUILD_MODULE, {
  service: PortalBuildModuleService,
})

export * from "./models"
