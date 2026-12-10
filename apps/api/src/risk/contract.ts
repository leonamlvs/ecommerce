export const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function id(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value);
}
function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export type AssessmentRequest = {
  schemaVersion: 1;
  requestId: string;
  externalOrderId: string;
  orderVersion: number;
  currency: "BRL";
  totalMinor: number;
  customerRef: string;
  payments: (
    | {
        paymentId: string;
        method: "CARD";
        amountMinor: number;
        instrumentRef: string;
      }
    | {
        paymentId: string;
        method: "PIX";
        amountMinor: number;
        instrumentRef?: never;
      }
  )[];
  context: { deviceRef: string; shippingAddressRef: string };
};

type Correlation = {
  assessmentId: string;
  requestId: string;
  externalOrderId: string;
  orderVersion: number;
  tenantId: string;
  demoSessionId: string | null;
  demoGenerationId: number | null;
};
export type Published = {
  status: "COMPLETED" | "AWAITING_REVIEW" | "ERROR" | "CANCELLED";
  decision: "APPROVE" | "DECLINE" | "REVIEW" | null;
  decisionVersion: number;
  reasonCodes: string[];
};
export type Assessment = Correlation & { status: string } & Partial<{
    decision: Published["decision"];
    decisionVersion: number | null;
    reasonCodes: string[];
  }>;
export type Callback = Correlation &
  Published & {
    schemaVersion: 1;
    eventId: string;
    type: "risk.decision.v1";
    occurredAt: string;
  };

const terminalCodes = [
  "RISK_APPROVED",
  "RISK_DECLINED",
  "MANUAL_REVIEW",
  "ASSESSMENT_ERROR",
  "ASSESSMENT_CANCELLED",
];
const active = ["RECEIVED", "QUEUED", "RUNNING"];
const all = [...active, "COMPLETED", "AWAITING_REVIEW", "ERROR", "CANCELLED"];

function correlation(value: Record<string, unknown>): Correlation | undefined {
  const {
    assessmentId,
    requestId,
    externalOrderId,
    orderVersion,
    tenantId,
    demoSessionId,
    demoGenerationId,
  } = value;
  if (
    !id(assessmentId) ||
    !id(requestId) ||
    !id(externalOrderId) ||
    !id(tenantId) ||
    !positive(orderVersion)
  )
    return;
  if (demoSessionId === null && demoGenerationId === null)
    return {
      assessmentId,
      requestId,
      externalOrderId,
      orderVersion,
      tenantId,
      demoSessionId,
      demoGenerationId,
    };
  if (id(demoSessionId) && positive(demoGenerationId))
    return {
      assessmentId,
      requestId,
      externalOrderId,
      orderVersion,
      tenantId,
      demoSessionId,
      demoGenerationId,
    };
}

function outcome(value: Record<string, unknown>): Published | undefined {
  const { status, decision, decisionVersion, reasonCodes } = value;
  if (
    !positive(decisionVersion) ||
    !Array.isArray(reasonCodes) ||
    !reasonCodes.length ||
    reasonCodes.length > 8 ||
    new Set(reasonCodes).size !== reasonCodes.length ||
    !reasonCodes.every((code) => terminalCodes.includes(code))
  )
    return;
  if ((status === "CANCELLED") !== reasonCodes.includes("ASSESSMENT_CANCELLED"))
    return;
  if (
    (status === "COMPLETED" &&
      (decision === "APPROVE" || decision === "DECLINE")) ||
    (status === "AWAITING_REVIEW" && decision === "REVIEW") ||
    ((status === "ERROR" || status === "CANCELLED") && decision === null)
  )
    return { status, decision, decisionVersion, reasonCodes };
}

export function parseAssessment(
  value: unknown,
  receipt: boolean,
): Assessment | undefined {
  if (
    !record(value) ||
    Object.keys(value).length !== (receipt ? 8 : 11) ||
    typeof value.status !== "string" ||
    !all.includes(value.status)
  )
    return;
  const base = correlation(value);
  if (!base) return;
  if (receipt) return { ...base, status: value.status };
  if (active.includes(value.status)) {
    if (
      value.decision === null &&
      value.decisionVersion === null &&
      Array.isArray(value.reasonCodes) &&
      !value.reasonCodes.length
    )
      return {
        ...base,
        status: value.status,
        decision: null,
        decisionVersion: null,
        reasonCodes: [],
      };
    return;
  }
  const result = outcome(value);
  if (result) return { ...base, ...result };
}

export function parseCallback(value: unknown): Callback | undefined {
  if (
    !record(value) ||
    Object.keys(value).length !== 15 ||
    value.schemaVersion !== 1 ||
    value.type !== "risk.decision.v1" ||
    !id(value.eventId) ||
    typeof value.occurredAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT/.test(value.occurredAt) ||
    !Number.isFinite(Date.parse(value.occurredAt))
  )
    return;
  const base = correlation(value),
    result = outcome(value);
  if (base && result)
    return {
      ...base,
      ...result,
      schemaVersion: 1,
      eventId: value.eventId,
      type: value.type,
      occurredAt: value.occurredAt,
    };
}
