import { useCustom } from "@refinedev/core";
import {
  Alert,
  Button,
  Flex,
  InputNumber,
  Select,
  Spin,
  Table,
  Typography,
} from "antd";
import { useState } from "react";
import { currency, dateTime, request, type Language } from "./panel";

const states = {
  OPEN: ["Aberta", "Open"],
  WON: ["Ganha", "Won"],
  LOST: ["Perdida", "Lost"],
  CLOSED: ["Encerrada", "Closed"],
} as const;
const reasons = {
  UNRECOGNIZED_TRANSACTION: [
    "Transação não reconhecida",
    "Unrecognized transaction",
  ],
  SERVICE_NOT_RECEIVED: ["Serviço não recebido", "Service not received"],
  DUPLICATE_CHARGE: ["Cobrança duplicada", "Duplicate charge"],
  OTHER_SYNTHETIC: ["Outro motivo sintético", "Other synthetic reason"],
} as const;
const labels = {
  FRAUD: ["Fraude confirmada", "Confirmed fraud"],
  LEGITIMATE: ["Legítima confirmada", "Confirmed legitimate"],
} as const;
type Dispute = {
  disputeId: string;
  paymentId: string;
  revision: number;
  status: keyof typeof states;
  reason: keyof typeof reasons;
  label: keyof typeof labels | null;
  amountMinor: number;
};
type Revision = Dispute & {
  observedAt: string;
  delivery: "PENDING" | "CONFIRMED" | "ABANDONED" | "LOCAL_ONLY";
};
type Payment = { id: string; method: string; paidMinor: string };

export function OrderDisputes({
  orderId,
  lang,
}: {
  orderId: string;
  lang: Language;
}) {
  const pt = lang === "pt";
  const index = pt ? 0 : 1;
  const url = `/v1/admin/orders/${orderId}/disputes`;
  const { result, query } = useCustom<{
    payments: Payment[];
    revisions: Revision[];
  }>({
    url,
    method: "get",
    queryOptions: { retry: false, refetchInterval: 5000 },
  });
  const [draft, setDraft] = useState<Dispute>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const delivery = {
    PENDING: ["Envio pendente", "Delivery pending"],
    CONFIRMED: ["Enviada", "Delivered"],
    ABANDONED: ["Requer reconciliação", "Reconciliation needed"],
    LOCAL_ONLY: ["Registro local", "Local record"],
  } as const;

  async function save() {
    if (!draft) return;
    setBusy(true);
    setError(false);
    try {
      await request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      setDraft(undefined);
      await query.refetch();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  const payments = result.data?.payments ?? [];
  const revisions = result.data?.revisions ?? [];
  return (
    <section aria-label={pt ? "Disputas do pedido" : "Order disputes"}>
      <Typography.Title level={3}>
        {pt ? "Disputas sintéticas" : "Synthetic disputes"}
      </Typography.Title>
      <Typography.Paragraph>
        <code>{orderId}</code>
      </Typography.Paragraph>
      {query.isPending ? (
        <Spin />
      ) : query.isError ? (
        <Alert
          showIcon
          type="error"
          message={
            pt
              ? "Não foi possível consultar as disputas."
              : "Disputes could not be loaded."
          }
        />
      ) : (
        <>
          <Button
            disabled={!payments.length || busy}
            onClick={() => {
              const first = payments[0];
              if (first)
                setDraft({
                  disputeId: crypto.randomUUID(),
                  paymentId: first.id,
                  revision: 1,
                  status: "OPEN",
                  reason: "UNRECOGNIZED_TRANSACTION",
                  label: null,
                  amountMinor: Number(first.paidMinor),
                });
            }}
          >
            {pt ? "Nova disputa" : "New dispute"}
          </Button>
          {!payments.length && (
            <Typography.Paragraph>
              {pt
                ? "Disponível após a liquidação de um pagamento."
                : "Available after a payment settles."}
            </Typography.Paragraph>
          )}
          {draft && (
            <Flex gap={12} wrap align="center" className="controls">
              <Select
                aria-label={pt ? "Pagamento" : "Payment"}
                value={draft.paymentId}
                disabled={draft.revision > 1}
                options={payments.map((p) => ({
                  value: p.id,
                  label: p.method + " · " + currency(p.paidMinor, lang),
                }))}
                onChange={(id) => {
                  const payment = payments.find((part) => part.id === id);
                  if (payment)
                    setDraft({
                      ...draft,
                      paymentId: id,
                      amountMinor: Number(payment.paidMinor),
                    });
                }}
              />
              <InputNumber
                aria-label={pt ? "Valor em centavos" : "Amount in cents"}
                precision={0}
                min={1}
                max={Number(
                  payments.find((p) => p.id === draft.paymentId)?.paidMinor ??
                    0,
                )}
                value={draft.amountMinor}
                onChange={(amount) =>
                  setDraft({ ...draft, amountMinor: amount ?? 0 })
                }
              />
              <Select
                aria-label={pt ? "Motivo" : "Reason"}
                value={draft.reason}
                options={Object.entries(reasons).map(([value, names]) => ({
                  value,
                  label: names[index],
                }))}
                onChange={(reason) => setDraft({ ...draft, reason })}
              />
              {draft.revision > 1 && (
                <>
                  <Select
                    aria-label={pt ? "Estado da disputa" : "Dispute status"}
                    value={draft.status}
                    options={Object.entries(states)
                      .filter(([value]) => value !== "OPEN")
                      .map(([value, names]) => ({
                        value,
                        label: names[index],
                      }))}
                    onChange={(status) => setDraft({ ...draft, status })}
                  />
                  <Select<NonNullable<Dispute["label"]> | "">
                    aria-label={
                      pt ? "Resultado confirmado" : "Confirmed outcome"
                    }
                    value={draft.label ?? ""}
                    options={[
                      { value: "", label: pt ? "Desconhecido" : "Unknown" },
                      ...Object.entries(labels).map(([value, names]) => ({
                        value,
                        label: names[index],
                      })),
                    ]}
                    onChange={(label) =>
                      setDraft({ ...draft, label: label || null })
                    }
                  />
                </>
              )}
              <Button
                type="primary"
                loading={busy}
                disabled={draft.amountMinor < 1}
                onClick={() => void save()}
              >
                {pt ? "Registrar revisão" : "Record revision"}
              </Button>
            </Flex>
          )}
          {error && (
            <Alert
              showIcon
              type="error"
              message={
                pt
                  ? "Não foi possível registrar esta revisão."
                  : "This revision could not be recorded."
              }
            />
          )}
          <Table<Revision>
            rowKey={(row) => row.disputeId + ":" + row.revision}
            dataSource={revisions}
            pagination={{ pageSize: 8 }}
            scroll={{ x: 700 }}
            columns={[
              {
                title: pt ? "Registro" : "Record",
                render: (_, row) =>
                  row.disputeId.slice(0, 8) + " · v" + row.revision,
              },
              {
                title: pt ? "Estado" : "Status",
                render: (_, row) => states[row.status][index],
              },
              {
                title: pt ? "Resultado" : "Outcome",
                render: (_, row) =>
                  row.label
                    ? labels[row.label][index]
                    : pt
                      ? "Desconhecido"
                      : "Unknown",
              },
              {
                title: pt ? "Valor" : "Amount",
                render: (_, row) => currency(row.amountMinor, lang),
              },
              {
                title: pt ? "Observada em" : "Observed at",
                render: (_, row) => dateTime(row.observedAt, lang),
              },
              {
                title: pt ? "Feedback" : "Feedback",
                render: (_, row) => delivery[row.delivery][index],
              },
              {
                render: (
                  _,
                  {
                    disputeId,
                    paymentId,
                    revision,
                    amountMinor,
                    status,
                    reason,
                    label,
                  },
                ) =>
                  revisions.find((row) => row.disputeId === disputeId)
                    ?.revision === revision && (
                    <Button
                      onClick={() =>
                        setDraft({
                          disputeId,
                          paymentId,
                          revision: revision + 1,
                          amountMinor,
                          status: status === "OPEN" ? "LOST" : status,
                          reason,
                          label,
                        })
                      }
                    >
                      {pt ? "Revisar" : "Revise"}
                    </Button>
                  ),
              },
            ]}
          />
        </>
      )}
    </section>
  );
}
