import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import type { ScopeColumns } from "../persistence/operation-scope";

export type OperationKind =
  "AUTHORIZE" | "SETTLE" | "CAPTURE" | "VOID" | "REFUND";
export type PaymentFact = {
  schemaVersion: 1;
  eventId: string;
  operationKey: string;
  providerOperationRef: string;
  kind: OperationKind;
  outcome: "CONFIRMED" | "FAILED";
  occurredAt: string;
  amountMinor?: number;
  currency?: "BRL";
};
export type Command = {
  id: string;
  attempt_id: string;
  kind: OperationKind;
  amount_minor: number;
  deadline: Date | null;
  related_capture_id: string | null;
};

type SimulatorRow = {
  operation_key: string;
  simulator_payment_id: string;
  kind: OperationKind;
  amount_minor: number;
  outcome: PaymentFact["outcome"];
  provider_ref: string;
  event_id: string;
  receipt_key: string | null;
  occurred_at: Date;
};

export function isReceipt(kind: OperationKind) {
  return kind === "CAPTURE" || kind === "SETTLE";
}

function toFact(entry: SimulatorRow): PaymentFact {
  const money =
    entry.outcome === "CONFIRMED" &&
    (isReceipt(entry.kind) || entry.kind === "REFUND");
  return {
    schemaVersion: 1,
    eventId: entry.event_id,
    operationKey: entry.operation_key,
    providerOperationRef: entry.provider_ref,
    kind: entry.kind,
    outcome: entry.outcome,
    occurredAt: entry.occurred_at.toISOString(),
    ...(money
      ? { amountMinor: entry.amount_minor, currency: "BRL" as const }
      : {}),
  };
}

export function createCardSimulator(db: Knex) {
  return {
    async lookup(scope: ScopeColumns, operationKey: string) {
      const row = await db("sim_card_operation")
        .where({ ...scope, operation_key: operationKey })
        .first<SimulatorRow>();
      return row && toFact(row);
    },
    async execute(scope: ScopeColumns, command: Command) {
      return db.transaction(async (trx) => {
        // This lock and ledger belong to the simulator and are independent of checkout locks.
        await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
          JSON.stringify([
            "sim-card",
            scope.session_id,
            scope.generation,
            command.attempt_id,
          ]),
        ]);
        const operations = await trx("sim_card_operation")
          .where({ ...scope, simulator_payment_id: command.attempt_id })
          .select<SimulatorRow[]>();
        const existing = operations.find(
          (row) => row.operation_key === command.id,
        );
        if (existing) {
          if (
            existing.kind !== command.kind ||
            existing.amount_minor !== command.amount_minor ||
            existing.receipt_key !== command.related_capture_id
          )
            throw new Error(
              "Synthetic operation conflicts with a durable result",
            );
          return toFact(existing);
        }
        if (
          command.kind !== "REFUND" &&
          operations.some((row) => row.kind === command.kind)
        )
          throw new Error("Synthetic attempt already used this operation kind");

        const authorization = operations.find(
          ({ kind, outcome }) =>
            kind === "AUTHORIZE" && outcome === "CONFIRMED",
        );
        const receipt = operations.find(
          ({ kind, outcome }) => isReceipt(kind) && outcome === "CONFIRMED",
        );
        const voided = operations.some(
          ({ kind, outcome }) => kind === "VOID" && outcome === "CONFIRMED",
        );
        const refunded = operations
          .filter(
            (row) =>
              row.kind === "REFUND" &&
              row.outcome === "CONFIRMED" &&
              row.receipt_key === command.related_capture_id,
          )
          .reduce((sum, row) => sum + row.amount_minor, 0);
        const clock = await trx.raw<{ rows: [{ now: Date }] }>(
          "SELECT clock_timestamp() AS now",
        );
        const now = clock.rows[0].now;
        const eligible = command.deadline === null || now < command.deadline;
        const allowed =
          (command.kind === "AUTHORIZE" && !receipt && !voided) ||
          (command.kind === "SETTLE" &&
            !authorization &&
            !receipt &&
            !voided) ||
          (command.kind === "CAPTURE" &&
            authorization?.amount_minor === command.amount_minor &&
            !voided) ||
          (command.kind === "VOID" &&
            authorization?.amount_minor === command.amount_minor &&
            !receipt) ||
          (command.kind === "REFUND" &&
            receipt !== undefined &&
            receipt.operation_key === command.related_capture_id &&
            receipt.amount_minor - refunded >= command.amount_minor);
        const entry: SimulatorRow = {
          operation_key: command.id,
          simulator_payment_id: command.attempt_id,
          kind: command.kind,
          amount_minor: command.amount_minor,
          outcome: eligible && allowed ? "CONFIRMED" : "FAILED",
          provider_ref: randomUUID(),
          event_id: randomUUID(),
          receipt_key: command.related_capture_id,
          occurred_at: now,
        };
        await trx("sim_card_operation").insert({ ...scope, ...entry });
        return toFact(entry);
      });
    },
  };
}

export type CardSimulator = ReturnType<typeof createCardSimulator>;
