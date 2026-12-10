export type Language = "pt" | "en";
export type Query = Record<string, string | string[] | undefined>;

export const categories = [
  "packs",
  "hydration",
  "camping",
  "accessories",
] as const;
const sorts = ["featured", "price-asc", "price-desc"] as const;
const statuses = [
  "added",
  "updated",
  "removed",
  "stock",
  "limit",
  "error",
] as const;

export function language(query: Query): Language {
  return query.lang === "en" ? "en" : "pt";
}

export function shopQuery(query: Query) {
  const q =
    typeof query.q === "string"
      ? query.q.trim().replaceAll("\0", "").slice(0, 100)
      : "";
  const category = categories.find((value) => value === query.category) ?? "";
  const sort = sorts.find((value) => value === query.sort) ?? "featured";
  const page =
    typeof query.page === "string" && /^\d{1,4}$/.test(query.page)
      ? Math.max(1, Math.min(1000, Number(query.page)))
      : 1;
  const price = (value: Query[string]) => {
    if (typeof value !== "string" || !/^\d{1,7}$/.test(value)) return "";
    return String(Math.min(Number(value), 1_000_000));
  };
  return {
    q,
    category,
    sort,
    page,
    inStock: query.available === "1",
    min: price(query.min),
    max: price(query.max),
    lang: language(query),
    notice: statuses.find((value) => value === query.notice),
  };
}

export type ShopQuery = ReturnType<typeof shopQuery>;

export function shopParams(filters: ShopQuery) {
  const params = new URLSearchParams();
  if (filters.lang === "en") params.set("lang", "en");
  if (filters.q) params.set("q", filters.q);
  if (filters.category) params.set("category", filters.category);
  if (filters.sort !== "featured") params.set("sort", filters.sort);
  if (filters.page > 1) params.set("page", String(filters.page));
  if (filters.inStock) params.set("available", "1");
  if (filters.min) params.set("min", filters.min);
  if (filters.max) params.set("max", filters.max);
  return params;
}

export function route(
  path: "/" | "/cart" | "/checkout" | `/orders/${string}`,
  lang: Language,
  notice?: string,
) {
  const params = new URLSearchParams();
  if (lang === "en") params.set("lang", "en");
  if (notice) params.set("notice", notice);
  const suffix = params.toString();
  return suffix ? `${path}?${suffix}` : path;
}

export function shopHref(filters: ShopQuery) {
  const params = shopParams(filters);
  if (filters.notice) params.set("notice", filters.notice);
  const suffix = params.toString();
  return suffix ? `/?${suffix}#catalog` : "/#catalog";
}

export function brl(amount: number, lang: Language) {
  return new Intl.NumberFormat(lang === "pt" ? "pt-BR" : "en-BR", {
    style: "currency",
    currency: "BRL",
  }).format(amount / 100);
}

export const copy = {
  pt: {
    catalog: "Catálogo",
    cart: "Carrinho",
    checkout: "Revisão do pedido",
    skip: "Pular para o conteúdo",
    headline: "Equipamentos para trilha.",
    heroCopy: "Para caminhadas de um dia e noites no acampamento.",
    browse: "Explorar catálogo",
    collection: "Catálogo",
    categories: {
      packs: "Mochilas",
      hydration: "Hidratação",
      camping: "Camping",
      accessories: "Acessórios",
    },
    all: "Todos",
    search: "Buscar produtos",
    placeholder: "Ex. mochila, garrafa…",
    submit: "Buscar",
    filters: "Mais filtros",
    sort: "Ordenar",
    featured: "Destaques",
    low: "Menor preço",
    high: "Maior preço",
    min: "Preço mín. (R$)",
    max: "Preço máx. (R$)",
    available: "Só em estoque",
    soldOut: "Esgotado",
    add: "Adicionar",
    next: "Próxima",
    previous: "Anterior",
    page: "Página",
    noResults: "Nenhum produto encontrado.",
    showAll: "Ver todos os produtos",
    cartEmpty: "Seu carrinho está vazio.",
    each: "por unidade",
    quantity: "Quantidade",
    update: "Atualizar",
    remove: "Remover",
    subtotal: "Subtotal",
    shipping: "Frete simulado",
    total: "Total",
    review: "Revisar pedido",
    back: "Voltar ao catálogo",
    backToCart: "Voltar ao carrinho",
    priceChanged: "Preço atualizado desde que o item foi adicionado.",
    stockChanged: "Quantidade indisponível. Ajuste ou remova o item.",
    cannotReview: "Revise os itens para continuar.",
    reviewHint: "Pagamento simulado. Nenhuma cobrança real será feita.",
    paymentMethod: "Forma de pagamento",
    payCard: "Cartão",
    payMixed: "Pix + cartão",
    pixAmount: "Valor no Pix (R$)",
    invalidSplit:
      "Informe um valor no Pix maior que zero e menor que o total. O restante vai no cartão.",
    cancelOrder: "Cancelar pedido",
    cancelRetry: "Não foi possível cancelar o pedido. Tente novamente.",
    placeOrder: "Fazer pedido",
    placingOrder: "Registrando pedido…",
    reviewChanged: "O carrinho mudou ou a reserva ficou indisponível.",
    refreshReview: "Atualizar revisão",
    retryOrder: "Não foi possível confirmar o pedido. Tente novamente.",
    orderTitle: "Detalhes do pedido",
    orderNumber: "Número do pedido",
    orderPending: "Pedido recebido. Aguardando o pagamento simulado.",
    orderReview: "Pedido em revisão. Aguardando a análise do pagamento.",
    orderCapturing: "Processando o pagamento simulado.",
    orderConfirmed: "Pedido confirmado. Pagamento simulado concluído.",
    orderCancelling:
      "Cancelamento em andamento. Estamos verificando o pagamento simulado.",
    orderCancelled: "Pedido cancelado.",
    refreshOrder: "Atualizar status",
    reservationUntil: "Reserva válida até (horário de Brasília)",
    notice: {
      added: "Produto adicionado ao carrinho.",
      updated: "Quantidade atualizada.",
      removed: "Produto removido.",
      stock: "O estoque disponível mudou.",
      limit: "O limite do carrinho foi atingido.",
      error: "Não foi possível salvar a alteração.",
    },
  },
  en: {
    catalog: "Catalog",
    cart: "Cart",
    checkout: "Order review",
    skip: "Skip to content",
    headline: "Hiking gear.",
    heroCopy: "For day hikes and nights at the campsite.",
    browse: "Explore catalog",
    collection: "Catalog",
    categories: {
      packs: "Backpacks",
      hydration: "Hydration",
      camping: "Camping",
      accessories: "Accessories",
    },
    all: "All gear",
    search: "Search products",
    placeholder: "E.g. backpack, bottle…",
    submit: "Search",
    filters: "More filters",
    sort: "Sort",
    featured: "Featured",
    low: "Price: low to high",
    high: "Price: high to low",
    min: "Min. price (R$)",
    max: "Max. price (R$)",
    available: "In stock only",
    soldOut: "Out of stock",
    add: "Add to cart",
    next: "Next",
    previous: "Previous",
    page: "Page",
    noResults: "No products found.",
    showAll: "See all products",
    cartEmpty: "Your cart is empty.",
    each: "each",
    quantity: "Quantity",
    update: "Update",
    remove: "Remove",
    subtotal: "Subtotal",
    shipping: "Simulated shipping",
    total: "Total",
    review: "Review order",
    back: "Back to catalog",
    backToCart: "Back to cart",
    priceChanged: "Price changed since you added this item.",
    stockChanged: "Quantity unavailable. Adjust or remove the item.",
    cannotReview: "Review the items before continuing.",
    reviewHint: "Simulated payment. No real charges will be made.",
    paymentMethod: "Payment method",
    payCard: "Card",
    payMixed: "Pix + card",
    pixAmount: "Pix amount (BRL)",
    invalidSplit:
      "Enter a Pix amount above zero and below the total. The remainder goes on the card.",
    cancelOrder: "Cancel order",
    cancelRetry: "We could not cancel your order. Try again.",
    placeOrder: "Place order",
    placingOrder: "Placing order…",
    reviewChanged:
      "The cart changed or the reservation is no longer available.",
    refreshReview: "Refresh order review",
    retryOrder: "We could not confirm your order. Try again.",
    orderTitle: "Order details",
    orderNumber: "Order number",
    orderPending: "Order received. Awaiting simulated payment.",
    orderReview: "Order under review. Awaiting payment assessment.",
    orderCapturing: "Processing the simulated payment.",
    orderConfirmed: "Order confirmed. Simulated payment completed.",
    orderCancelling:
      "Cancellation in progress. We are checking the simulated payment.",
    orderCancelled: "Order cancelled.",
    refreshOrder: "Refresh status",
    reservationUntil: "Reserved until (Brasília time)",
    notice: {
      added: "Item added to your cart.",
      updated: "Quantity updated.",
      removed: "Item removed.",
      stock: "Available stock has changed.",
      limit: "The cart limit has been reached.",
      error: "The change could not be saved.",
    },
  },
} as const;
