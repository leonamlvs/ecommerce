import { randomUUID } from "node:crypto";
import Link from "next/link";
import { brl, copy, language, type Query, route } from "../../lib/shop";
import { readCart } from "../../lib/storefront-api";
import { Header, ProductPhoto, Totals } from "../components";
import { SubmitOrder } from "./submit-order";

export default async function CheckoutPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const lang = language(await searchParams);
  const t = copy[lang];
  const snapshot = await readCart(true);
  return (
    <>
      <Header
        lang={lang}
        count={snapshot?.count ?? 0}
        languageHref={route("/checkout", lang === "pt" ? "en" : "pt")}
      />
      <main
        className="shell purchase"
        id="main"
        lang={lang === "pt" ? "pt-BR" : "en"}
      >
        <Link className="back" href={route("/cart", lang)}>
          ← {t.backToCart}
        </Link>
        <h1>{t.checkout}</h1>
        {snapshot?.cartId && snapshot.quote ? (
          <div className="purchase-grid">
            <ul className="cart-items">
              {snapshot.items.map((item) => (
                <li className="cart-item" key={item.id}>
                  <ProductPhoto photo={item.photo} />
                  <div className="cart-item-info">
                    <h2>{lang === "pt" ? item.name : item.nameEn}</h2>
                    <p>
                      {item.quantity} × {brl(item.unitMinor, lang)}
                    </p>
                    {item.priceChanged && (
                      <p className="warning">{t.priceChanged}</p>
                    )}
                  </div>
                  <strong className="line-price">
                    {brl(item.lineMinor, lang)}
                  </strong>
                </li>
              ))}
            </ul>
            <aside className="summary">
              <Totals cart={snapshot} lang={lang} />
              <p>{t.reviewHint}</p>
              <SubmitOrder
                lang={lang}
                attempt={{
                  cartId: snapshot.cartId,
                  quote: snapshot.quote,
                  key: randomUUID(),
                  totalMinor: snapshot.totalMinor,
                }}
              />
            </aside>
          </div>
        ) : (
          <p className="notice" role="status">
            {t.cannotReview}
          </p>
        )}
      </main>
    </>
  );
}
