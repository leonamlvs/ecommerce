"use server";

import { randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { type Language, route, type ShopQuery, shopHref } from "../lib/shop";
import {
  cartCookie,
  changeCart,
  createOrder,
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
): Promise<CheckoutIssue> {
  let result;
  try {
    result = await createOrder(attempt);
  } catch {
    return "retry";
  }
  if ("issue" in result) return result.issue;
  redirect(route(`/orders/${encodeURIComponent(result.order.orderId)}`, lang));
}
