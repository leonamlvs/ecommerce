import Link from "next/link";
import {
  brl,
  copy,
  language,
  type Query,
  route,
  shopQuery,
} from "../../lib/shop";
import { readCart } from "../../lib/storefront-api";
import { updateCart } from "../actions";
import { Header, ProductPhoto, Totals } from "../components";

export default async function CartPage({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const query = await searchParams;
  const lang = language(query);
  const { notice } = shopQuery(query);
  const t = copy[lang];
  const cart = await readCart();
  const action = updateCart.bind(null, lang);
  return (
    <>
      <Header
        lang={lang}
        count={cart?.count ?? 0}
        languageHref={route("/cart", lang === "pt" ? "en" : "pt")}
      />
      <main
        className="shell purchase"
        id="main"
        lang={lang === "pt" ? "pt-BR" : "en"}
      >
        <Link className="back" href={`${route("/", lang)}#catalog`}>
          ← {t.back}
        </Link>
        <h1>{t.cart}</h1>
        {notice && (
          <p className="notice" role="status">
            {t.notice[notice]}
          </p>
        )}
        {!cart?.items.length ? (
          <div className="empty">
            <p>{t.cartEmpty}</p>
            <Link
              className="button primary"
              href={`${route("/", lang)}#catalog`}
            >
              {t.browse} →
            </Link>
          </div>
        ) : (
          <div className="purchase-grid">
            <ul className="cart-items">
              {cart.items.map((item) => (
                <li className="cart-item" key={item.id}>
                  <ProductPhoto photo={item.photo} />
                  <div className="cart-item-info">
                    <h2>{lang === "pt" ? item.name : item.nameEn}</h2>
                    <p>
                      {brl(item.unitMinor, lang)} {t.each}
                    </p>
                    {item.priceChanged && (
                      <p className="warning">{t.priceChanged}</p>
                    )}
                    {!item.purchasable && (
                      <p className="warning">{t.stockChanged}</p>
                    )}
                    <div className="item-actions">
                      <form action={action}>
                        <input type="hidden" name="sku" value={item.id} />
                        <label>
                          <span className="sr-only">{t.quantity}</span>
                          <input
                            name="quantity"
                            type="number"
                            min={1}
                            max={10}
                            defaultValue={item.quantity}
                            required
                          />
                        </label>
                        <button className="button outline">{t.update}</button>
                      </form>
                      <form action={action}>
                        <input type="hidden" name="sku" value={item.id} />
                        <input type="hidden" name="quantity" value="0" />
                        <button className="text-button">{t.remove}</button>
                      </form>
                    </div>
                  </div>
                  <strong className="line-price">
                    {brl(item.lineMinor, lang)}
                  </strong>
                </li>
              ))}
            </ul>
            <aside className="summary">
              <Totals cart={cart} lang={lang} />
              {cart.canReview ? (
                <Link
                  className="button primary wide"
                  href={route("/checkout", lang)}
                >
                  {t.review} →
                </Link>
              ) : (
                <p className="warning">{t.cannotReview}</p>
              )}
            </aside>
          </div>
        )}
      </main>
    </>
  );
}
