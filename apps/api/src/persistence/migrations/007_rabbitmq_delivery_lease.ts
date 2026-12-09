import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE outbox_delivery ADD COLUMN relay_token uuid,
      ADD CONSTRAINT confirmed_delivery_has_no_lease CHECK (status = 'PENDING' OR relay_token IS NULL);
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE outbox_delivery
      DROP CONSTRAINT confirmed_delivery_has_no_lease, DROP COLUMN relay_token;
  `);
}
