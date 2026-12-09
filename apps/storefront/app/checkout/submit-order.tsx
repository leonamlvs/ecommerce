"use client";

import { useActionState } from "react";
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
  const [issue, submit, pending] = useActionState<CheckoutIssue | null>(
    placeOrder.bind(null, lang, attempt),
    null,
  );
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
    <form action={submit}>
      {issue === "retry" && <p role="alert">{t.retryOrder}</p>}
      <button className="button primary" disabled={pending}>
        {pending ? t.placingOrder : t.placeOrder}
      </button>
    </form>
  );
}
