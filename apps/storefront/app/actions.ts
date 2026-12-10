"use server";

import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { type Language, route, type ShopQuery, shopHref } from "../lib/shop";
import {
  cartCookie,
  changeCart,
  createOrder,
  requestCancellation,
  tokenFromCookie,
  type CheckoutAttempt,
  type CheckoutIssue,
} from "../lib/storefront-api";

async function mutate(form: FormData, method: "POST" | "PUT") {
  const sku = form.get("sku");
  const rawQuantity = form.get("quantity");
  if (
    typeof sku !== "string" ||
    !/^[\da-f-]{36}$/i.test(sku) ||
    typeof rawQuantity !== "string" ||
    !/^(?:[0-9]|10)$/.test(rawQuantity)
  )
    return "error";
  const quantity = Number(rawQuantity);
  const jar = await cookies();
  let token = tokenFromCookie(jar.get(cartCookie)?.value);
  if (!token) {
    const request = await headers();
    const loopback = /^(localhost|127\.0\.0\.1)(?::\d+)?$/.test(
      request.get("host") ?? "",
    );
    token = randomBytes(32).toString("base64url");
    jar.set(cartCookie, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure:
        !loopback || request.get("origin")?.startsWith("https://") === true,
      maxAge: 7 * 24 * 60 * 60,
    });
  }
  try {
    const issue = await changeCart(token, sku, quantity, method);
    return (
      issue ??
      (method === "POST" ? "added" : quantity === 0 ? "removed" : "updated")
    );
  } catch {
    return "error";
  }
}

export async function addProduct(filters: ShopQuery, form: FormData) {
  redirect(shopHref({ ...filters, notice: await mutate(form, "POST") }));
}

export async function updateCart(lang: Language, form: FormData) {
  redirect(route("/cart", lang, await mutate(form, "PUT")));
}

export async function placeOrder(
  lang: Language,
  attempt: CheckoutAttempt,
  _previous: CheckoutIssue | null,
  form: FormData,
): Promise<CheckoutIssue> {
  const method = form.get("payment-method");
  let payments: Parameters<typeof createOrder>[1];
  if (method === "PIX") {
    payments = [{ method: "PIX", amountMinor: attempt.totalMinor }];
  } else if (method === "MIXED") {
    const text = String(form.get("pix-amount") ?? "").trim();
    const [, major, fraction = ""] =
      /^(\d{1,7})(?:[,.](\d{1,2}))?$/.exec(text) ?? [];
    const amount = Number(major) * 100 + Number(fraction.padEnd(2, "0"));
    if (
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount >= attempt.totalMinor
    )
      return "payment";
    payments = [
      { method: "PIX", amountMinor: amount },
      {
        method: "CARD",
        amountMinor: attempt.totalMinor - amount,
        instrumentRef: "synthetic-card-1",
      },
    ];
  } else if (method !== "CARD") {
    return "payment";
  }
  let result;
  try {
    result = await createOrder(attempt, payments);
  } catch {
    return "retry";
  }
  if ("issue" in result) return result.issue;
  redirect(route(`/orders/${encodeURIComponent(result.order.orderId)}`, lang));
}

export async function cancelOrder(
  lang: Language,
  orderId: string,
): Promise<boolean> {
  try {
    if (!(await requestCancellation(orderId))) return true;
  } catch {
    return true;
  }
  redirect(route(`/orders/${encodeURIComponent(orderId)}`, lang));
}
