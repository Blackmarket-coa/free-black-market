import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import run, { planInventoryItemOwners } from "../link-unowned-inventory-items"

/**
 * The backfill's rule, alone, and its argument handling. The Postgres proof
 * (a dry run that writes nothing, then `apply`) is in
 * integration-tests/http/vendor-inventory-ownership.spec.ts.
 */

describe("planInventoryItemOwners", () => {
  const productOfVariant = new Map([
    ["variant_p1", "prod_p"],
    ["variant_p2", "prod_p2"],
    ["variant_f", "prod_f"],
    ["variant_storeless", "prod_storeless"],
  ])
  const storesOfProduct = new Map<string, string[]>([
    ["prod_p", ["sel_P"]],
    ["prod_p2", ["sel_P"]],
    ["prod_f", ["sel_F"]],
  ])

  it("links an item to the one store whose products require it, and lists the rest with a reason", () => {
    const plan = planInventoryItemOwners(
      ["iitem_one", "iitem_two_variants_one_store", "iitem_shared", "iitem_orphan", "iitem_storeless", "iitem_deleted_variant", "iitem_one"],
      [
        { inventory_item_id: "iitem_one", variant_id: "variant_p1" },
        { inventory_item_id: "iitem_two_variants_one_store", variant_id: "variant_p1" },
        { inventory_item_id: "iitem_two_variants_one_store", variant_id: "variant_p2" },
        { inventory_item_id: "iitem_shared", variant_id: "variant_p1" },
        { inventory_item_id: "iitem_shared", variant_id: "variant_f" },
        { inventory_item_id: "iitem_storeless", variant_id: "variant_storeless" },
        // A variant Query no longer returns (soft-deleted): not counted.
        { inventory_item_id: "iitem_deleted_variant", variant_id: "variant_gone" },
      ],
      productOfVariant,
      storesOfProduct
    )
    // With the products that require each item, for the operator to check.
    expect(plan.link).toEqual([
      { inventory_item_id: "iitem_one", seller_id: "sel_P", product_ids: ["prod_p"] },
      { inventory_item_id: "iitem_two_variants_one_store", seller_id: "sel_P", product_ids: ["prod_p", "prod_p2"] },
    ])
    expect(plan.leftAlone).toEqual([
      { inventory_item_id: "iitem_deleted_variant", reason: "no live variant of a store's product requires it" },
      { inventory_item_id: "iitem_orphan", reason: "no live variant of a store's product requires it" },
      { inventory_item_id: "iitem_shared", reason: "products of 2 stores require it: sel_F, sel_P" },
      { inventory_item_id: "iitem_storeless", reason: "no live variant of a store's product requires it" },
    ])
  })
})

describe("arguments", () => {
  function container() {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const resolve = jest.fn((key: string) => {
      if (key === ContainerRegistrationKeys.LOGGER) return logger
      throw new Error(`read ${key} before the arguments were accepted`)
    })
    return { container: { resolve } as never, resolve }
  }

  it.each([[["--apply"]], [["aply"]], [["apply", "dry-run"]]])("refuses %j before reading anything", async (args) => {
    const c = container()
    await expect(run({ container: c.container, args } as never)).rejects.toThrow(/refused/)
    expect(c.resolve.mock.calls.map(([key]) => key)).toEqual([ContainerRegistrationKeys.LOGGER])
  })
})
