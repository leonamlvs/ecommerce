import Link from "next/link";
import { notFound } from "next/navigation";
import { brl, copy, language, type Query, route } from "../../../lib/shop";
import { readCart, readOrder } from "../../../lib/storefront-api";
import { Header } from "../../components";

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
  const pending = order.status === "PENDING";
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
          <p>{pending ? t.orderPending : t.orderCancelled}</p>
          <dl>
            <dt>{t.orderNumber}</dt>
            <dd>{order.orderId}</dd>
            <dt>{t.total}</dt>
            <dd>{brl(order.totalMinor, lang)}</dd>
            {pending && (
              <>
                <dt>{t.reservationUntil}</dt>
                <dd>
                  <time dateTime={order.reservationExpiresAt}>{deadline}</time>
                </dd>
              </>
            )}
          </dl>
          <Link className="back" href={route("/", lang)}>
            ← {t.back}
          </Link>
        </section>
      </main>
    </>
  );
}
