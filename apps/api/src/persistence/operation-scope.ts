import type { Knex } from "knex";
import { type DemoGeneration, withReadyDemoGeneration } from "./demo-session";

export type OperationScope = DemoGeneration | "standalone";
export type ScopeColumns = Readonly<{ session_id: string; generation: number }>;
export const standaloneScope: ScopeColumns = {
  session_id: "00000000-0000-0000-0000-000000000000",
  generation: 0,
};

export type ScopedEffect<Result> = (
  transaction: Knex.Transaction,
  scope: ScopeColumns,
) => Promise<Result>;

export function withOperationScope<Result>(
  db: Knex,
  scope: OperationScope,
  effect: ScopedEffect<Result>,
): Promise<Result> {
  if (scope === "standalone") {
    return db.transaction(
      (transaction) => effect(transaction, standaloneScope),
      { isolationLevel: "read committed" },
    );
  }

  const sessionId = scope.sessionId.toLowerCase();
  const { generation } = scope;
  return withReadyDemoGeneration(db, { sessionId, generation }, (transaction) =>
    effect(transaction, { session_id: sessionId, generation }),
  );
}
