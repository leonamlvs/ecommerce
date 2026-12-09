import Link from "next/link";
import {
  brl,
  categories,
  copy,
  type Query,
  route,
  shopHref,
  shopQuery,
} from "../lib/shop";
import { readCart, readCatalog } from "../lib/storefront-api";
import { addProduct } from "./actions";
import { Header, ProductPhoto } from "./components";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<Query>;
}) {
  const filters = shopQuery(await searchParams);
  const { lang } = filters;
  const t = copy[lang];
  const [catalog, cart] = await Promise.all([readCatalog(filters), readCart()]);
  const reset = shopQuery(lang === "en" ? { lang: "en" } : {});
  const set = (changes: Partial<typeof filters>) =>
    shopHref({ ...filters, notice: undefined, ...changes });
  return (
    <>
      <Header
        lang={lang}
        count={cart?.count ?? 0}
        languageHref={set({ lang: lang === "pt" ? "en" : "pt" })}
      />
      <main id="main" lang={lang === "pt" ? "pt-BR" : "en"}>
        <div className="shell">
          <section className="hero">
            <div className="hero-content">
              <h1>{t.headline}</h1>
              <p>{t.heroCopy}</p>
              <a className="button hero-button" href="#catalog">
                {t.browse}
                <span aria-hidden="true">↘</span>
              </a>
            </div>
          </section>
          <section
            className="catalog"
            id="catalog"
            aria-labelledby="catalog-title"
          >
            <div className="catalog-heading">
              <h2 id="catalog-title">{t.collection}</h2>
            </div>
            <nav
              className="category-nav"
              aria-label={lang === "pt" ? "Categorias" : "Categories"}
            >
              <Link
                className={!filters.category ? "selected" : undefined}
                aria-current={!filters.category ? "page" : undefined}
                href={set({ category: "", page: 1 })}
              >
                {t.all}
              </Link>
              {categories.map((category) => (
                <Link
                  key={category}
                  className={
                    filters.category === category ? "selected" : undefined
                  }
                  aria-current={
                    filters.category === category ? "page" : undefined
                  }
                  href={set({ category, page: 1 })}
                >
                  {t.categories[category]}
                </Link>
              ))}
            </nav>
            <form className="catalog-search" action="/#catalog">
              {lang === "en" && <input type="hidden" name="lang" value="en" />}
              {filters.category && (
                <input type="hidden" name="category" value={filters.category} />
              )}
              <div className="search-row">
                <label className="search-label">
                  <span className="sr-only">{t.search}</span>
                  <span className="search-icon" aria-hidden="true" />
                  <input
                    type="search"
                    name="q"
                    placeholder={t.placeholder}
                    maxLength={100}
                    defaultValue={filters.q}
                  />
                </label>
                <label className="sort-label">
                  <span className="sr-only">{t.sort}</span>
                  <select name="sort" defaultValue={filters.sort}>
                    <option value="featured">{t.featured}</option>
                    <option value="price-asc">{t.low}</option>
                    <option value="price-desc">{t.high}</option>
                  </select>
                </label>
                <button className="button primary">{t.submit}</button>
              </div>
              <details
                className="filters"
                open={
                  Boolean(filters.min || filters.max || filters.inStock) ||
                  undefined
                }
              >
                <summary>{t.filters}</summary>
                <div className="filter-row">
                  <label>
                    {t.min}
                    <input
                      type="number"
                      name="min"
                      min={0}
                      max={1000000}
                      defaultValue={filters.min}
                    />
                  </label>
                  <label>
                    {t.max}
                    <input
                      type="number"
                      name="max"
                      min={0}
                      max={1000000}
                      defaultValue={filters.max}
                    />
                  </label>
                  <label className="stock-filter">
                    <input
                      type="checkbox"
                      name="available"
                      value="1"
                      defaultChecked={filters.inStock}
                    />
                    {t.available}
                  </label>
                </div>
              </details>
            </form>
            {filters.notice && (
              <p className="notice" role="status">
                {t.notice[filters.notice]}
              </p>
            )}
            {catalog.items.length === 0 ? (
              <div className="empty">
                <p>{t.noResults}</p>
                <Link href={shopHref(reset)}>{t.showAll} →</Link>
              </div>
            ) : (
              <div className="product-grid">
                {catalog.items.map((item) => {
                  const name = lang === "pt" ? item.name : item.nameEn;
                  const category = categories.find(
                    (key) => key === item.category,
                  );
                  return (
                    <article className="product-card" key={item.id}>
                      <ProductPhoto photo={item.photo} />
                      <div className="product-content">
                        {category && (
                          <p className="product-category">
                            {t.categories[category]}
                          </p>
                        )}
                        <h3>{name}</h3>
                        <p className="product-description">
                          {lang === "pt"
                            ? item.description
                            : item.descriptionEn}
                        </p>
                        <div className="product-action">
                          <strong>{brl(item.unitMinor, lang)}</strong>
                          <form action={addProduct.bind(null, filters)}>
                            <input type="hidden" name="sku" value={item.id} />
                            <input type="hidden" name="quantity" value="1" />
                            <button
                              className="button outline"
                              aria-label={
                                item.available ? `${t.add} ${name}` : undefined
                              }
                              disabled={item.available === 0}
                            >
                              {item.available ? t.add : t.soldOut}
                            </button>
                          </form>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
            {(catalog.hasMore || catalog.page > 1) && (
              <nav className="pagination" aria-label={t.page}>
                {catalog.page > 1 && (
                  <Link
                    className="button outline"
                    href={set({ page: catalog.page - 1 })}
                  >
                    ← {t.previous}
                  </Link>
                )}
                <span>
                  {t.page} {catalog.page}
                </span>
                {catalog.hasMore && (
                  <Link
                    className="button outline"
                    href={set({ page: catalog.page + 1 })}
                  >
                    {t.next} →
                  </Link>
                )}
              </nav>
            )}
          </section>
        </div>
      </main>
      <footer className="shell site-footer">
        <Link href={route("/", lang)}>Terreno.</Link>
        <span>{lang === "pt" ? "Loja demonstrativa" : "Demo store"}</span>
      </footer>
    </>
  );
}
