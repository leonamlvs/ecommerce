"use client";

import { useActionState, useState } from "react";
import { copy, type Language, route } from "../../lib/shop";
import type { CheckoutAttempt, CheckoutIssue } from "../../lib/storefront-api";
import { placeOrder } from "../actions";

export function SubmitOrder({
  lang,
  attempt,
}: {
  lang: Language;
  attempt: CheckoutAttempt;
}) {
  const [issue, submit, pending] = useActionState<
    CheckoutIssue | null,
    FormData
  >(placeOrder.bind(null, lang, attempt), null);
  const [method, setMethod] = useState("CARD");
  const t = copy[lang];
  if (issue === "review") {
    return (
      <>
        <p role="alert">{t.reviewChanged}</p>
        <a className="button primary" href={route("/checkout", lang)}>
          {t.refreshReview}
        </a>
      </>
    );
  }
  return (
    <form action={submit} className="payment-fields">
      <label>
        {t.paymentMethod}
        <select
          name="payment-method"
          value={method}
          onChange={(event) => setMethod(event.target.value)}
        >
          <option value="CARD">{t.payCard}</option>
          <option value="PIX">Pix</option>
          <option value="MIXED">{t.payMixed}</option>
        </select>
      </label>
      {method === "MIXED" && (
        <label>
          {t.pixAmount}
          <input
            name="pix-amount"
            inputMode="decimal"
            required
            aria-invalid={issue === "payment"}
          />
        </label>
      )}
      {issue === "payment" && <p role="alert">{t.invalidSplit}</p>}
      {issue === "retry" && <p role="alert">{t.retryOrder}</p>}
      <button className="button primary" disabled={pending}>
        {pending ? t.placingOrder : t.placeOrder}
      </button>
    </form>
  );
}
