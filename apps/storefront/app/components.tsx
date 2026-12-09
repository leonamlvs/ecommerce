import Link from "next/link";
import type { CartSnapshot } from "../../api/src/storefront/types";
import { brl, copy, type Language, route } from "../lib/shop";

export function Header({
  lang,
  count,
  languageHref,
}: {
  lang: Language;
  count: number;
  languageHref: string;
}) {
  const t = copy[lang];
  return (
    <header className="site-header" lang={lang === "pt" ? "pt-BR" : "en"}>
      <a className="skip" href="#main">
        {t.skip}
      </a>
      <div className="shell header-row">
        <Link className="brand" href={route("/", lang)}>
          <span className="mountains" aria-hidden="true">
            <i />
            <i />
          </span>
          Terreno<span className="brand-dot">.</span>
        </Link>
        <nav
          className="header-nav"
          aria-label={lang === "pt" ? "Navegação principal" : "Main navigation"}
        >
          <Link className="header-catalog" href={`${route("/", lang)}#catalog`}>
            {t.catalog}
          </Link>
          <Link
            className="language"
            href={languageHref}
            hrefLang={lang === "pt" ? "en" : "pt-BR"}
            lang={lang === "pt" ? "en" : "pt-BR"}
            aria-label={lang === "pt" ? "English" : "Português"}
          >
            {lang === "pt" ? "EN" : "PT"}
          </Link>
          <Link className="cart-link" href={route("/cart", lang)}>
            <span className="bag" aria-hidden="true" />
            <span>{t.cart}</span>
            <span className="cart-count">{count}</span>
          </Link>
        </nav>
      </div>
    </header>
  );
}

export function ProductPhoto({ photo }: { photo: number }) {
  return (
    <div className="photo" aria-hidden="true">
      <span data-photo={photo} />
    </div>
  );
}

export function Totals({ cart, lang }: { cart: CartSnapshot; lang: Language }) {
  const t = copy[lang];
  return (
    <dl className="totals">
      <div>
        <dt>{t.subtotal}</dt>
        <dd>{brl(cart.subtotalMinor, lang)}</dd>
      </div>
      <div>
        <dt>{t.shipping}</dt>
        <dd>{brl(cart.shippingMinor, lang)}</dd>
      </div>
      <div className="total">
        <dt>{t.total}</dt>
        <dd>{brl(cart.totalMinor, lang)}</dd>
      </div>
    </dl>
  );
}
