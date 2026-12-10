import Link from "next/link";
import { notFound } from "next/navigation";
import { brl, copy, language, type Query, route } from "../../../lib/shop";
import { readCart, readOrder } from "../../../lib/storefront-api";
import { Header } from "../../components";
import { CancelOrder } from "./cancel-order";
import { RefreshOrder } from "./refresh-order";

export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ orderId: string }>;
  searchParams: Promise<Query>;
}) {
  const [{ orderId }, query] = await Promise.all([params, searchParams]);
  const lang = language(query);
  const t = copy[lang];
  const order = await readOrder(orderId);
  if (!order) notFound();
  const cart = await readCart();
  const message = {
    PENDING: order.riskStatus === "REVIEW" ? t.orderReview : t.orderPending,
    CAPTURE_PENDING: t.orderCapturing,
    CONFIRMED: t.orderConfirmed,
    CANCELLATION_PENDING: t.orderCancelling,
    CANCELLED: t.orderCancelled,
  }[order.status];
  const reserved =
    order.status === "PENDING" || order.status === "CAPTURE_PENDING";
  const pending = reserved || order.status === "CANCELLATION_PENDING";
  const locale = lang === "pt" ? "pt-BR" : "en";
  const deadline = new Intl.DateTimeFormat(locale, {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "America/Sao_Paulo",
  }).format(new Date(order.reservationExpiresAt));
  return (
    <>
      <Header
        lang={lang}
        count={cart?.count ?? 0}
        languageHref={route(
          `/orders/${order.orderId}`,
          lang === "pt" ? "en" : "pt",
        )}
      />
      <main className="shell purchase" id="main" lang={locale}>
        <h1>{t.orderTitle}</h1>
        <section className="summary order-details">
          <p role="status">{message}</p>
          <dl>
            <dt>{t.orderNumber}</dt>
            <dd>{order.orderId}</dd>
            <dt>{t.total}</dt>
            <dd>{brl(order.totalMinor, lang)}</dd>
            {reserved && (
              <>
                <dt>{t.reservationUntil}</dt>
                <dd>
                  <time dateTime={order.reservationExpiresAt}>{deadline}</time>
                </dd>
              </>
            )}
          </dl>
          {pending && <RefreshOrder label={t.refreshOrder} />}
          {(reserved || order.status === "CONFIRMED") && (
            <CancelOrder lang={lang} id={order.orderId} />
          )}
          <Link className="back" href={route("/", lang)}>
            ← {t.back}
          </Link>
        </section>
      </main>
    </>
  );
}
