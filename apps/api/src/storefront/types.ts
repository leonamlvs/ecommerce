export type CatalogItem = {
  id: string;
  code: string;
  slug: string;
  category: string;
  name: string;
  nameEn: string;
  description: string;
  descriptionEn: string;
  photo: number;
  unitMinor: number;
  available: number;
  currency: "BRL";
};

export type CatalogPage = {
  items: CatalogItem[];
  page: number;
  hasMore: boolean;
};

export type CartLine = Pick<
  CatalogItem,
  | "id"
  | "code"
  | "name"
  | "nameEn"
  | "description"
  | "descriptionEn"
  | "unitMinor"
  | "photo"
  | "available"
> & {
  quantity: number;
  lineMinor: number;
  priceChanged: boolean;
  purchasable: boolean;
};

export type CartSnapshot = {
  items: CartLine[];
  currency: "BRL";
  count: number;
  subtotalMinor: number;
  shippingMinor: number;
  discountMinor: number;
  totalMinor: number;
  canReview: boolean;
};
