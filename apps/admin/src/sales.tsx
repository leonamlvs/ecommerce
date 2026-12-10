import { useCustom } from "@refinedev/core";
import { Alert, Space, Spin, Table, Tag, Typography } from "antd";
import { currency, dateTime, type Language } from "./panel";

type Day = {
  day: string;
  confirmedOrders: string;
  cancelledOrders: string;
  grossMinor: string;
  paidMinor: string;
  refundedMinor: string;
  netMinor: string;
};
type Projection = {
  status: "UNAVAILABLE" | "ACTIVE" | "PAUSED" | "BLOCKED";
  buildId?: string;
  asOf?: string | null;
  sampledAt?: string | null;
  lag?: string;
  data: Day[];
};

export function Sales({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const { result, query } = useCustom<Projection>({
    url: "/v1/admin/sales",
    method: "get",
    queryOptions: { retry: false, refetchInterval: 15_000 },
  });
  if (query.isPending)
    return <Spin aria-label={pt ? "Carregando" : "Loading"} />;
  if (query.isError)
    return (
      <Alert
        showIcon
        type="error"
        message={
          pt
            ? "Não foi possível consultar as vendas."
            : "Sales could not be loaded."
        }
      />
    );
  const report = result.data;
  if (!report?.buildId)
    return (
      <Alert
        showIcon
        type="info"
        message={
          pt
            ? "A projeção de vendas ainda não foi ativada."
            : "The sales projection has not been activated."
        }
      />
    );

  const labels = {
    UNAVAILABLE: pt ? "Indisponível" : "Unavailable",
    ACTIVE: pt ? "Ativa" : "Active",
    PAUSED: pt ? "Em troca de versão" : "Switching builds",
    BLOCKED: pt ? "Consumo interrompido" : "Consumption blocked",
  };
  const localNumber = new Intl.NumberFormat(pt ? "pt-BR" : "en");
  const number = (value: string) => localNumber.format(BigInt(value));
  const money = (value: string) => currency(value, lang);
  return (
    <>
      <Space wrap className="controls" role="status">
        <Tag color={report.status === "ACTIVE" ? "green" : "orange"}>
          {labels[report.status]}
        </Tag>
        <Typography.Text>
          {pt ? "Atraso Kafka" : "Kafka lag"} ·{" "}
          {report.lag === undefined ? "N/A" : number(report.lag)}{" "}
          {pt ? "registros" : "records"}
        </Typography.Text>
        {report.asOf && (
          <Typography.Text>
            {pt ? "Último consumo" : "Last consumed"} ·{" "}
            {dateTime(report.asOf, lang)}
          </Typography.Text>
        )}
        {report.sampledAt && (
          <Typography.Text type="secondary">
            {pt ? "Atraso medido em" : "Lag sampled at"} ·{" "}
            {dateTime(report.sampledAt, lang)}
          </Typography.Text>
        )}
        <Typography.Text copyable={{ text: report.buildId }}>
          {pt ? "Versão" : "Build"} <code>{report.buildId.slice(0, 8)}</code>
        </Typography.Text>
      </Space>
      <Table<Day>
        rowKey="day"
        pagination={false}
        scroll={{ x: 840 }}
        dataSource={report.data}
        locale={{
          emptyText: pt
            ? "Nenhuma venda no histórico projetado."
            : "No sales in the projected history.",
        }}
        columns={[
          { title: pt ? "Dia (UTC)" : "Day (UTC)", dataIndex: "day" },
          {
            title: pt ? "Confirmados" : "Confirmed orders",
            dataIndex: "confirmedOrders",
            align: "right",
            render: number,
          },
          {
            title: pt ? "Cancelados" : "Cancelled orders",
            dataIndex: "cancelledOrders",
            align: "right",
            render: number,
          },
          {
            title: pt ? "Vendas brutas" : "Gross sales",
            dataIndex: "grossMinor",
            align: "right",
            render: money,
          },
          {
            title: pt ? "Recebido" : "Collected",
            dataIndex: "paidMinor",
            align: "right",
            render: money,
          },
          {
            title: pt ? "Reembolsado" : "Refunded",
            dataIndex: "refundedMinor",
            align: "right",
            render: money,
          },
          {
            title: pt ? "Recebido líquido" : "Net collected",
            dataIndex: "netMinor",
            align: "right",
            render: money,
          },
        ]}
      />
    </>
  );
}
