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
  cartId: string | null;
  quote: string | null;
  items: CartLine[];
  currency: "BRL";
  count: number;
  subtotalMinor: number;
  shippingMinor: number;
  discountMinor: number;
  totalMinor: number;
  canReview: boolean;
};

export type PaymentComponent =
  | { method: "CARD"; amountMinor: number; instrumentRef: string }
  | { method: "PIX"; amountMinor: number };

type Delivery = {
  cartId: string;
  shippingAddressId: "synthetic-address-1";
};

export type CheckoutRequest = Delivery &
  (
    | { payment: { method: "CARD"; instrumentRef: string }; payments?: never }
    | { payments: PaymentComponent[]; payment?: never }
  );

export type OrderView = {
  orderId: string;
  status:
    | "PENDING"
    | "CAPTURE_PENDING"
    | "CONFIRMED"
    | "CANCELLATION_PENDING"
    | "CANCELLED";
  currency: "BRL";
  totalMinor: number;
  reservationExpiresAt: string;
  riskStatus?: "REVIEW";
};
