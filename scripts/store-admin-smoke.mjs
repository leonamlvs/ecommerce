import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium, expect } from "@playwright/test";

test("store operators can view orders, stock, and sales; customers cannot", async () => {
  const origin = process.env.ADMIN_PUBLIC_ORIGIN;
  assert(origin && new URL(origin).hostname === "127.0.0.1");

  async function call(path, options, status) {
    const response = await fetch(origin + path, options);
    assert.equal(response.status, status);
    return response.json();
  }
  const headers = {
    Authorization: "Bearer " + randomBytes(32).toString("base64url"),
    "Content-Type": "application/json",
  };
  const catalog = await call("/v1/catalog", {}, 200);
  const sku = catalog.items.find((item) => item.available > 1);
  assert(sku);
  await call(
    "/v1/cart/items/" + sku.id,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ quantity: 1 }),
    },
    200,
  );
  const preview = await call("/v1/cart/checkout-preview", { headers }, 200);
  const { orderId } = await call(
    "/v1/orders",
    {
      method: "POST",
      headers: {
        ...headers,
        "Checkout-Quote": preview.quote,
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        cartId: preview.cartId,
        shippingAddressId: "synthetic-address-1",
        payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
      }),
    },
    201,
  );

  await call("/v1/admin/orders", {}, 401);
  await call("/v1/admin/sales", {}, 401);
  const disputes = origin + `/v1/admin/orders/${orderId}/disputes`;
  assert.equal((await fetch(disputes)).status, 401);
  const browser = await chromium.launch();
  async function login(username, password) {
    assert(password);
    const page = await browser.newPage();
    await page.goto(origin + "/admin/");
    await page.getByRole("link", { name: "Entrar com Keycloak" }).click();
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(password);
    await page.locator("#kc-login").click();
    return page;
  }
  try {
    const customer = await login(
      "synthetic-user",
      process.env.KEYCLOAK_SYNTHETIC_PASSWORD,
    );
    await expect(
      customer.getByText("Seu usuário não tem acesso ao painel."),
    ).toBeVisible();
    assert.equal(
      (await customer.request.get(origin + "/v1/admin/orders")).status(),
      403,
    );
    assert.equal(
      (await customer.request.get(origin + "/v1/admin/sales")).status(),
      403,
    );
    assert.equal((await customer.request.get(disputes)).status(), 403);

    const operator = await login(
      "synthetic-store-operator",
      process.env.KEYCLOAK_OPERATOR_PASSWORD,
    );
    await expect(operator.getByText(orderId, { exact: true })).toBeVisible();
    await expect
      .poll(async () => {
        const response = await operator.request.get(disputes);
        assert.equal(response.status(), 200);
        return (await response.json()).payments.length;
      })
      .toBe(1);
    await operator.reload();
    const orderRow = operator.getByRole("row").filter({ hasText: orderId });
    await orderRow.getByRole("button", { name: "Disputas" }).click();
    await operator.getByRole("button", { name: "Nova disputa" }).click();
    await operator.getByRole("button", { name: "Registrar revisão" }).click();
    await expect(
      operator.getByText("Registro local", { exact: true }),
    ).toBeVisible();
    const {
      revisions: [first],
    } = await (await operator.request.get(disputes)).json();
    assert.equal(first.status, "OPEN");
    assert.equal(first.label, null);
    const revision = {
      disputeId: first.disputeId,
      paymentId: first.paymentId,
      revision: 2,
      status: "LOST",
      reason: first.reason,
      label: "FRAUD",
      amountMinor: first.amountMinor,
    };
    const write = (data, source = origin) =>
      operator.request.post(disputes, { data, headers: { Origin: source } });
    assert.equal((await write(revision, "http://127.0.0.1:1")).status(), 403);
    assert.equal(
      (
        await write({ ...revision, amountMinor: first.amountMinor + 1 })
      ).status(),
      422,
    );
    assert.equal((await write(revision)).status(), 200);
    assert.equal((await write(revision)).status(), 200);
    assert.equal(
      (await write({ ...revision, label: "LEGITIMATE" })).status(),
      409,
    );
    const { revisions } = await (await operator.request.get(disputes)).json();
    assert.deepEqual(
      revisions.map((row) => [row.revision, row.status, row.label]),
      [
        [2, "LOST", "FRAUD"],
        [1, "OPEN", null],
      ],
    );
    await operator.keyboard.press("Escape");
    await operator.getByRole("tab", { name: "Estoque" }).click();
    await expect(
      operator.getByRole("columnheader", { name: "Disponível" }),
    ).toBeVisible();
    const inventory = await operator.request.get(
      origin + "/v1/admin/inventory",
    );
    assert.equal(inventory.status(), 200);
    const item = (await inventory.json()).data.find((row) => row.id === sku.id);
    assert(item);
    assert.equal(item.available, item.physical - item.reserved);
    await operator.getByRole("tab", { name: "Vendas" }).click();
    await expect(
      operator.getByText("A projeção de vendas ainda não foi ativada."),
    ).toBeVisible();
    const sales = await operator.request.get(origin + "/v1/admin/sales");
    assert.equal(sales.status(), 200);
    assert.equal(sales.headers()["cache-control"], "no-store");
    assert.deepEqual(await sales.json(), { status: "UNAVAILABLE", data: [] });
    assert.equal(
      (await operator.request.get(origin + "/v1/admin/orders?page=0")).status(),
      400,
    );
    assert.equal(
      (
        await operator.request.get(origin + "/v1/admin/orders", {
          headers: { "X-Demo-Context": "spoof" },
        })
      ).status(),
      403,
    );
    await operator.getByRole("button", { name: "Sair" }).click();
    await expect(
      operator.getByRole("link", { name: "Entrar com Keycloak" }),
    ).toBeVisible();
    assert.equal(
      (await operator.request.get(origin + "/v1/admin/orders")).status(),
      401,
    );
  } finally {
    await browser.close();
  }
});
