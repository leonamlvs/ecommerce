import { record, uuid } from "../risk/contract";

export const disputeStatuses = ["OPEN", "WON", "LOST", "CLOSED"] as const;
export const disputeReasons = [
  "UNRECOGNIZED_TRANSACTION",
  "SERVICE_NOT_RECEIVED",
  "DUPLICATE_CHARGE",
  "OTHER_SYNTHETIC",
] as const;
export type Dispute = {
  disputeId: string;
  paymentId: string;
  revision: number;
  status: (typeof disputeStatuses)[number];
  reason: (typeof disputeReasons)[number];
  label: "FRAUD" | "LEGITIMATE" | null;
  amountMinor: number;
};

export function parseDispute(body: unknown): Dispute | undefined {
  if (!record(body) || Object.keys(body).length !== 7) return;
  const { disputeId, paymentId, revision, status, reason, label, amountMinor } =
    body;
  if (
    typeof disputeId !== "string" ||
    !uuid.test(disputeId) ||
    typeof paymentId !== "string" ||
    !uuid.test(paymentId) ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision > 2_147_483_647 ||
    typeof amountMinor !== "number" ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor < 1 ||
    amountMinor > 100_000_000 ||
    (label !== null && label !== "FRAUD" && label !== "LEGITIMATE") ||
    (status === "OPEN" && label !== null)
  )
    return;
  const checkedStatus = disputeStatuses.find((value) => value === status);
  const checkedReason = disputeReasons.find((value) => value === reason);
  if (!checkedStatus || !checkedReason) return;
  return {
    disputeId: disputeId.toLowerCase(),
    paymentId: paymentId.toLowerCase(),
    revision,
    status: checkedStatus,
    reason: checkedReason,
    label,
    amountMinor,
  };
}

export type Feedback = {
  assessmentId: string;
  externalFeedbackId: string;
  revision: number;
  observedAt: string;
  paymentRef: string;
  evidence: "SYNTHETIC_OPERATOR";
  kind: "DISPUTE";
  label: Dispute["label"];
  dispute: {
    status: Dispute["status"];
    reason: Dispute["reason"];
    amountMinor: number;
    currency: "BRL";
  };
};
