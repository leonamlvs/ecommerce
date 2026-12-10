import { expect, test } from "@playwright/test";

test("pesquisa, altera o carrinho e faz um pedido em BRL", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Equipamentos para trilha." }),
  ).toBeVisible();
  await page.getByRole("link", { name: /Próxima/ }).click();
  await expect(page.getByText("Página 2")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Mochila Serra 18 L" }),
  ).toBeVisible();
  await page.getByRole("searchbox", { name: "Buscar produtos" }).fill("Caneca");
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Caneca Abrigo" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Garrafa Cume 750 mL" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Adicionar Caneca Abrigo" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Produto adicionado ao carrinho.",
  );
  expect(
    (await page.context().cookies()).find(
      ({ name }) => name === "terreno_cart",
    ),
  ).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  await page.getByRole("link", { name: /Carrinho\s*1/ }).click();
  await page.getByRole("spinbutton", { name: "Quantidade" }).fill("2");
  await page.getByRole("button", { name: "Atualizar" }).click();
  await expect(page.getByRole("status")).toHaveText("Quantidade atualizada.");
  await page.reload();
  await expect(
    page.getByRole("spinbutton", { name: "Quantidade" }),
  ).toHaveValue("2");
  await page.getByRole("link", { name: /Revisar pedido/ }).click();
  await expect(
    page.getByRole("heading", { name: "Revisão do pedido" }),
  ).toBeVisible();
  await expect(page.locator(".total dd")).toHaveText(/119,80/);
  await expect(page.getByText(/Nenhuma cobrança/)).toBeVisible();

  await page.getByRole("button", { name: "Fazer pedido" }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
  await expect(
    page.getByRole("heading", { name: "Detalhes do pedido" }),
  ).toBeVisible();
  if (process.env.PAYMENT_MODE === "standalone") {
    await expect(page.getByRole("status")).toHaveText(
      "Pedido confirmado. Pagamento simulado concluído.",
      { timeout: 20_000 },
    );
  } else {
    await expect(page.getByRole("status")).toHaveText(
      "Pedido recebido. Aguardando o pagamento simulado.",
    );
    await expect(page.locator("time")).toHaveAttribute("datetime", /Z$/);
  }
  await expect(page.getByText(/119,80/)).toBeVisible();

  const isolated = await browser.newContext({ baseURL });
  try {
    const visitor = await isolated.newPage();
    await visitor.goto("/cart");
    await expect(visitor.getByText("Seu carrinho está vazio.")).toBeVisible();
    expect((await visitor.goto(page.url()))?.status()).toBe(404);
  } finally {
    await isolated.close();
  }

  await page.getByRole("link", { name: "English" }).click();
  await expect(
    page.getByRole("heading", { name: "Order details" }),
  ).toBeVisible();
  if (process.env.PAYMENT_MODE === "standalone") {
    await expect(page.getByRole("status")).toHaveText(
      "Order confirmed. Simulated payment completed.",
    );
  }
  await page.getByRole("link", { name: /Cart\s*0/ }).click();
  await expect(page.getByText("Your cart is empty.")).toBeVisible();
  await page.goto("/?q=Caneca");
  await page.getByRole("button", { name: "Adicionar Caneca Abrigo" }).click();
  await page.getByRole("link", { name: /Carrinho\s*1/ }).click();
  await page.getByRole("button", { name: "Remover" }).click();
  await expect(page.getByText("Seu carrinho está vazio.")).toBeVisible();
});

test("mobile catalog responds to category, availability and language controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByRole("link", { name: "Acessórios" }).click();
  await expect(page.getByRole("button", { name: "Esgotado" })).toBeDisabled();
  await page.getByText("Mais filtros").click();
  await page.getByLabel("Só em estoque").check();
  await page.getByRole("button", { name: "Buscar", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Lanterna Vaga-lume" }),
  ).toHaveCount(0);
  await page.getByRole("link", { name: "English" }).click();
  await expect(
    page.getByRole("heading", { name: "Hiking gear." }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Horizonte Sun Hat" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("divide o pagamento entre Pix e cartão e solicita cancelamento", async ({
  page,
}) => {
  await page.goto("/?q=Caneca");
  await page.getByRole("button", { name: "Adicionar Caneca Abrigo" }).click();
  await page.getByRole("link", { name: /Carrinho\s*1/ }).click();
  await page.getByRole("link", { name: "Revisar pedido" }).click();
  await page.getByLabel("Forma de pagamento").selectOption("MIXED");
  await page.getByLabel("Valor no Pix (R$)").fill("1000");
  await page.getByRole("button", { name: "Fazer pedido" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Informe um valor no Pix" }),
  ).toBeVisible();
  await page.getByLabel("Valor no Pix (R$)").fill("20,00");
  await page.getByRole("button", { name: "Fazer pedido" }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
  if (process.env.PAYMENT_MODE === "standalone") {
    await expect(page.getByRole("status")).toContainText("Pedido confirmado", {
      timeout: 20_000,
    });
  }
  await page.getByRole("button", { name: "Cancelar pedido" }).click();
  await expect(page.getByRole("status")).toHaveText("Pedido cancelado.", {
    timeout: 20_000,
  });
});
