"use client";

import { useActionState } from "react";
import { copy, type Language } from "../../../lib/shop";
import { cancelOrder } from "../../actions";

export function CancelOrder({ lang, id }: { lang: Language; id: string }) {
  const [failed, submit, pending] = useActionState(
    cancelOrder.bind(null, lang, id),
    false,
  );
  return (
    <form action={submit}>
      {failed && <p role="alert">{copy[lang].cancelRetry}</p>}
      <button type="submit" className="button" disabled={pending}>
        {copy[lang].cancelOrder}
      </button>
    </form>
  );
}
