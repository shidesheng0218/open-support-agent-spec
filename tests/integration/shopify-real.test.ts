import { beforeAll, describe, expect, it } from "vitest";
import { ORDER_STATUSES } from "@osas/core";
import { ShopifyAdapter, shopifyConfigFromEnv } from "@osas/shopify-adapter";

type ToolContext = Parameters<ShopifyAdapter["getOrder"]>[0];

/**
 * Opt-in real Shopify tests. Required when SHOPIFY_TEST_MODE=1:
 * SHOPIFY_SHOP_DOMAIN, SHOPIFY_ADMIN_ACCESS_TOKEN,
 * SHOPIFY_TEST_ORDER_ID and SHOPIFY_TEST_CUSTOMER_ID.
 */
const enabled = process.env.SHOPIFY_TEST_MODE === "1";
const run = describe.skipIf(!enabled);
const ctx: ToolContext = {
  tenantId: "test-tenant",
  principal: { actorType: "human", actorId: "integration-test", permission: "read" },
};

let adapter: ShopifyAdapter;
let orderId: string;
let customerId: string;

beforeAll(() => {
  if (!enabled) return;
  orderId = process.env.SHOPIFY_TEST_ORDER_ID ?? "";
  customerId = process.env.SHOPIFY_TEST_CUSTOMER_ID ?? "";
  if (!orderId || !customerId) {
    throw new Error("SHOPIFY_TEST_ORDER_ID and SHOPIFY_TEST_CUSTOMER_ID are required");
  }
  adapter = new ShopifyAdapter({ config: shopifyConfigFromEnv(process.env) });
});

run("Shopify real integration", () => {
  it("fetches and maps an order by ID", async () => {
    const order = await adapter.getOrder(ctx, orderId);

    expect(order.id).toMatch(/^shopify_order_\d+$/);
    expect(order.tenantId).toBe(ctx.tenantId);
    expect(ORDER_STATUSES).toContain(order.status);
    expect(order.total.minorUnits).toBeGreaterThan(0);
    expect(order.total.currency).toMatch(/^[A-Z]{3}$/);
    expect(Number.isNaN(Date.parse(order.createdAt))).toBe(false);
  });

  it("lists orders for a Shopify customer", async () => {
    const orders = await adapter.listOrders(ctx, customerId);

    expect(orders.length).toBeGreaterThan(0);
    for (const order of orders) {
      expect(order.customerId).toMatch(/^shopify_customer_/);
      expect(order.tenantId).toBe(ctx.tenantId);
    }
  });

  it("fails closed for a non-existent order", async () => {
    await expect(adapter.getOrder(ctx, "999999999999999")).rejects.toThrow(/not found/i);
  });

  it("keeps concurrent read calls isolated", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => adapter.listOrders(ctx, customerId)),
    );

    expect(results).toHaveLength(10);
    for (const orders of results) expect(orders.length).toBeGreaterThan(0);
  }, { timeout: 30_000 });

  it("rejects invalid credentials without fabricating data", async () => {
    const invalid = new ShopifyAdapter({
      config: { ...shopifyConfigFromEnv(process.env), adminAccessToken: "invalid-token" },
    });

    await expect(invalid.listOrders(ctx, customerId)).rejects.toThrow(/401|403|unauthorized/i);
  });
});

run("Shopify real performance", () => {
  it("completes an order fetch within 2 seconds", async () => {
    const started = Date.now();
    await adapter.getOrder(ctx, orderId);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("completes a customer order list within 3 seconds", async () => {
    const started = Date.now();
    await adapter.listOrders(ctx, customerId);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
