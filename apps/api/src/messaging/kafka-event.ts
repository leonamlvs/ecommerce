import { createHash } from "node:crypto";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const standalone = "00000000-0000-0000-0000-000000000000";
const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/;
const traceId = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const eventTopics: readonly string[] = [
  "ec.orders.v1",
  "ec.payments.v1",
];

export type KafkaEvent = Readonly<{
  messageId: string;
  producer: string;
  type: string;
  schemaVersion: 1;
  occurredAt: string;
  correlationId: string;
  aggregateId: string;
  aggregateVersion: number;
  streamId: string;
  streamSequence: number;
  scope: { sessionId: string; generation: number };
  causationId?: string;
  traceparent?: string;
  demoSessionId?: string;
  demoGenerationId?: number;

  payload: Record<string, unknown>;
}>;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function integer(value: unknown, min: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= min
  );
}

function hasKeys(value: object, keys: string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function validPayload(
  event: Record<string, unknown>,
  body: Record<string, unknown>,
) {
  if (body.orderId !== event.aggregateId || body.currency !== "BRL")
    return false;
  if (event.streamId === "ec.orders")
    return (
      ["order.created", "order.confirmed", "order.cancelled"].includes(
        String(event.type),
      ) &&
      hasKeys(body, ["orderId", "totalMinor", "currency"]) &&
      integer(body.totalMinor, 0)
    );
  return (
    ["payment.paid", "payment.refunded"].includes(String(event.type)) &&
    hasKeys(body, [
      "orderId",
      "paymentId",
      "operationId",
      "amountMinor",
      "currency",
    ]) &&
    matches(body.paymentId, uuid) &&
    matches(body.operationId, uuid) &&
    body.operationId === event.causationId &&
    integer(body.amountMinor, 1)
  );
}

export function parseKafkaEvent(
  value: unknown,
  topic: string,
): KafkaEvent | undefined {
  if (
    !object(value) ||
    !Object.keys(value).every((key) =>
      [
        "messageId",
        "producer",
        "type",
        "schemaVersion",
        "occurredAt",
        "correlationId",
        "aggregateId",
        "aggregateVersion",
        "streamId",
        "streamSequence",
        "scope",
        "payload",
        "causationId",
        "traceparent",
        "demoSessionId",
        "demoGenerationId",
      ].includes(key),
    ) ||
    value.producer !== "ecommerce" ||
    typeof value.streamId !== "string" ||
    !eventTopics.includes(topic) ||
    value.streamId + ".v1" !== topic ||
    value.schemaVersion !== 1 ||
    typeof value.type !== "string" ||
    !matches(value.messageId, uuid) ||
    !matches(value.aggregateId, uuid) ||
    !matches(value.correlationId, identifier) ||
    !matches(value.occurredAt, utc) ||
    Number.isNaN(Date.parse(value.occurredAt)) ||
    !integer(value.aggregateVersion, 1) ||
    !integer(value.streamSequence, 1) ||
    (value.causationId !== undefined && !matches(value.causationId, uuid)) ||
    (value.traceparent !== undefined && !matches(value.traceparent, traceId)) ||
    !object(value.scope) ||
    !hasKeys(value.scope, ["sessionId", "generation"]) ||
    !matches(value.scope.sessionId, uuid) ||
    !integer(value.scope.generation, 0) ||
    (value.scope.generation === 0
      ? value.scope.sessionId !== standalone ||
        value.demoSessionId !== undefined ||
        value.demoGenerationId !== undefined
      : value.scope.sessionId === standalone ||
        value.demoSessionId !== value.scope.sessionId ||
        value.demoGenerationId !== value.scope.generation) ||
    !object(value.payload) ||
    !validPayload(value, value.payload)
  )
    return;
  return value as KafkaEvent;
}

export function streamKey(event: KafkaEvent) {
  const { sessionId, generation } = event.scope;
  return JSON.stringify([
    event.producer,
    sessionId,
    generation,
    event.streamId,
    event.aggregateId,
  ]);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!object(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

export function eventHash(event: KafkaEvent) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(event)))
    .digest("hex");
}
