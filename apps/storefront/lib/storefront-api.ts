import { cookies } from "next/headers";
import type {
  CartSnapshot,
  CatalogPage,
  CheckoutRequest,
  OrderView,
  PaymentComponent,
} from "../../api/src/storefront/types";
import { type ShopQuery, shopParams } from "./shop";

export const cartCookie = "terreno_cart";
const emptyCart: CartSnapshot = {
  cartId: null,
  quote: null,
  items: [],
  currency: "BRL",
  count: 0,
  subtotalMinor: 0,
  discountMinor: 0,
  shippingMinor: 0,
  totalMinor: 0,
  canReview: false,
};

export function tokenFromCookie(value?: string) {
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}

function api(path: string, options?: RequestInit) {
  const base = process.env.STOREFRONT_API_URL ?? "http://127.0.0.1:3001";
  return fetch(new URL(`/v1${path}`, base), {
    ...options,
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
}

export async function readCatalog(filters: ShopQuery): Promise<CatalogPage> {
  const query = shopParams(filters);
  query.delete("lang");
  query.delete("min");
  query.delete("max");
  if (filters.min) query.set("minMinor", String(Number(filters.min) * 100));
  if (filters.max) query.set("maxMinor", String(Number(filters.max) * 100));
  const response = await api(`/catalog?${query}`);
  if (response.status === 400)
    return { items: [], page: filters.page, hasMore: false };
  if (!response.ok) throw new Error("Catalog unavailable");
  return response.json();
}

export async function readCart(review = false): Promise<CartSnapshot | null> {
  const token = tokenFromCookie((await cookies()).get(cartCookie)?.value);
  if (!token) return review ? null : emptyCart;
  const response = await api(review ? "/cart/checkout-preview" : "/cart", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (review && response.status === 409) return null;
  if (!response.ok) throw new Error("Cart unavailable");
  return response.json();
}

export async function changeCart(
  token: string,
  sku: string,
  quantity: number,
  method: "POST" | "PUT",
) {
  const response = await api(`/cart/items/${encodeURIComponent(sku)}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ quantity }),
  });
  if (response.ok) return undefined;
  const problem: { code?: string } = await response.json();
  if (
    problem.code === "STOCK_UNAVAILABLE" ||
    problem.code === "PRODUCT_UNAVAILABLE"
  )
    return "stock";
  if (problem.code === "QUANTITY_LIMIT" || problem.code === "CART_LIMIT")
    return "limit";
  return "error";
}

export type CheckoutAttempt = {
  cartId: string;
  quote: string;
  key: string;
  totalMinor: number;
};
export type CheckoutIssue = "review" | "retry" | "payment";

export async function createOrder(
  attempt: CheckoutAttempt,
  payments?: PaymentComponent[],
): Promise<{ order: OrderView } | { issue: CheckoutIssue }> {
  const token = tokenFromCookie((await cookies()).get(cartCookie)?.value);
  if (!token) return { issue: "review" };
  const payload: CheckoutRequest = {
    cartId: attempt.cartId,
    shippingAddressId: "synthetic-address-1",
    ...(payments
      ? { payments }
      : { payment: { method: "CARD", instrumentRef: "synthetic-card-1" } }),
  };
  const response = await api("/orders", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": attempt.key,
      "Checkout-Quote": attempt.quote,
    },
    body: JSON.stringify(payload),
  });
  if (response.status === 201) return { order: await response.json() };
  if ([401, 404, 409].includes(response.status)) return { issue: "review" };
  return { issue: "retry" };
}

export async function requestCancellation(orderId: string) {
  const token = tokenFromCookie((await cookies()).get(cartCookie)?.value);
  if (!token) return false;
  const response = await api(`/orders/${encodeURIComponent(orderId)}/cancel`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  return response.status === 202;
}

export async function readOrder(orderId: string): Promise<OrderView | null> {
  const token = tokenFromCookie((await cookies()).get(cartCookie)?.value);
  if (!token) return null;
  const response = await api(`/orders/${encodeURIComponent(orderId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error("Order unavailable");
  return response.json();
}
