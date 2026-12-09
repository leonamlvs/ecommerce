import type { Knex } from "knex";

const scope = "session_id, generation";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE orders (
      session_id uuid NOT NULL, generation bigint NOT NULL, id uuid NOT NULL,
      cart_id uuid NOT NULL, shipping_address_id text NOT NULL,
      state text NOT NULL CHECK (state IN ('PENDING', 'CANCELLED')),
      risk_state text NOT NULL DEFAULT 'PENDING' CHECK (risk_state = 'PENDING'),
      order_version integer NOT NULL DEFAULT 1 CHECK (order_version > 0),
      currency text NOT NULL CHECK (currency = 'BRL'),
      subtotal_minor integer NOT NULL CHECK (subtotal_minor > 0),
      shipping_minor integer NOT NULL CHECK (shipping_minor >= 0),
      discount_minor integer NOT NULL CHECK (discount_minor >= 0),
      total_minor integer NOT NULL CHECK (total_minor BETWEEN 1 AND 100000000),
      created_at timestamptz NOT NULL,
      reservation_expires_at timestamptz NOT NULL,
      hard_deadline timestamptz NOT NULL,
      cancelled_at timestamptz,
      CHECK (total_minor = subtotal_minor + shipping_minor - discount_minor),
      CHECK (hard_deadline = created_at + interval '60 minutes'),
      CHECK (reservation_expires_at > created_at AND reservation_expires_at <= hard_deadline),
      CHECK ((state = 'CANCELLED') = (cancelled_at IS NOT NULL)),
      PRIMARY KEY (${scope}, id),
      FOREIGN KEY (${scope}, cart_id) REFERENCES cart (${scope}, id)
    );
    CREATE INDEX pending_order_expiry ON orders (${scope}, reservation_expires_at, id)
      WHERE state = 'PENDING';

    CREATE TABLE order_item (
      session_id uuid NOT NULL, generation bigint NOT NULL, order_id uuid NOT NULL, sku_id uuid NOT NULL,
      sku_code text NOT NULL, name text NOT NULL, name_en text NOT NULL,
      description text NOT NULL, description_en text NOT NULL,
      quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
      unit_minor integer NOT NULL CHECK (unit_minor BETWEEN 1 AND 100000000),
      discount_minor integer NOT NULL DEFAULT 0 CHECK (discount_minor >= 0 AND discount_minor <= unit_minor * quantity),
      PRIMARY KEY (${scope}, order_id, sku_id),
      FOREIGN KEY (${scope}, order_id) REFERENCES orders (${scope}, id),
      FOREIGN KEY (${scope}, sku_id) REFERENCES catalog_sku (${scope}, id)
    );

    CREATE TABLE reservation (
      session_id uuid NOT NULL, generation bigint NOT NULL, order_id uuid NOT NULL, sku_id uuid NOT NULL,
      quantity integer NOT NULL CHECK (quantity > 0),
      state text NOT NULL CHECK (state IN ('ACTIVE', 'EXPIRED')),
      PRIMARY KEY (${scope}, order_id, sku_id),
      FOREIGN KEY (${scope}, order_id, sku_id) REFERENCES order_item (${scope}, order_id, sku_id)
    );

    CREATE TABLE stock_movement (
      session_id uuid NOT NULL, generation bigint NOT NULL, order_id uuid NOT NULL, sku_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('RESERVE', 'EXPIRE')),
      quantity integer NOT NULL CHECK (quantity > 0),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (${scope}, order_id, sku_id, kind),
      FOREIGN KEY (${scope}, order_id, sku_id) REFERENCES reservation (${scope}, order_id, sku_id)
    );

    CREATE TABLE payment (
      session_id uuid NOT NULL, generation bigint NOT NULL, order_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      method text NOT NULL CHECK (method = 'CARD'),
      instrument_ref text NOT NULL CHECK (instrument_ref ~ '^synthetic-[A-Za-z0-9][A-Za-z0-9._:-]{0,117}$'),
      state text NOT NULL CHECK (state IN ('PENDING', 'CANCELLED')),
      amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 1 AND 100000000),
      currency text NOT NULL CHECK (currency = 'BRL'),
      paid_minor bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
      refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
      refund_reserved_minor bigint NOT NULL DEFAULT 0 CHECK (refund_reserved_minor >= 0),
      CHECK (refunded_minor + refund_reserved_minor <= paid_minor),
      PRIMARY KEY (${scope}, id), UNIQUE (${scope}, order_id, method),
      FOREIGN KEY (${scope}, order_id) REFERENCES orders (${scope}, id)
    );
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw("LOCK TABLE orders IN ACCESS EXCLUSIVE MODE");
  if (await db("orders").first("id")) {
    throw new Error(
      "Cannot roll back checkout schema after orders have been created",
    );
  }
  for (const table of [
    "payment",
    "stock_movement",
    "reservation",
    "order_item",
    "orders",
  ]) {
    await db.schema.dropTable(table);
  }
}
