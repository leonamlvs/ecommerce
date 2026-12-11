import { useCustom } from "@refinedev/core";
import {
  Alert,
  Button,
  Drawer,
  Flex,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
} from "antd";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { currency, dateTime, Panel, type Language } from "./panel";
import { OrderDisputes } from "./disputes";
import { Sales } from "./sales";
import "./styles.css";

const title = { pt: "Operação da loja", en: "Store operations" };
const orderStates = {
  PENDING: ["Em processamento", "Processing"],
  CAPTURE_PENDING: ["Captura pendente", "Capture pending"],
  CONFIRMED: ["Confirmado", "Confirmed"],
  CANCELLATION_PENDING: ["Cancelamento pendente", "Cancellation pending"],
  CANCELLED: ["Cancelado", "Cancelled"],
} as const;
const riskStates = {
  PENDING: ["Pendente", "Pending"],
  REVIEW: ["Em revisão", "In review"],
  APPROVED: ["Aprovado", "Approved"],
  DECLINED: ["Recusado", "Declined"],
  NOT_REQUIRED: ["Dispensado", "Not required"],
  ERROR: ["Erro", "Error"],
} as const;
type Order = {
  id: string;
  state: keyof typeof orderStates;
  risk: keyof typeof riskStates;
  totalMinor: string;
  paidMinor: string;
  refundedMinor: string;
  createdAt: string;
};
type Item = {
  id: string;
  code: string;
  name: string;
  nameEn: string;
  physical: number;
  reserved: number;
  available: number;
};

function PageControls({
  lang,
  page,
  next,
  onChange,
}: {
  lang: Language;
  page: number;
  next?: boolean;
  onChange: (page: number) => void;
}) {
  return (
    <Space className="page-controls">
      <Button disabled={page <= 1} onClick={() => onChange(page - 1)}>
        {lang === "pt" ? "Anterior" : "Previous"}
      </Button>
      <Button
        disabled={!next || page >= 100}
        onClick={() => onChange(page + 1)}
      >
        {lang === "pt" ? "Próxima" : "Next"}
      </Button>
    </Space>
  );
}

function Orders({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const [page, setPage] = useState(1);
  const [state, setState] = useState("");
  const [disputeOrder, setDisputeOrder] = useState<string>();
  const parameters = new URLSearchParams({ page: String(page) });
  if (state) parameters.set("state", state);
  const { result, query } = useCustom<{ data: Order[]; hasNext: boolean }>({
    url: `/v1/admin/orders?${parameters}`,
    method: "get",
    queryOptions: { retry: false },
  });
  const money = (value: string) => currency(value, lang);
  return (
    <>
      <Flex className="controls">
        <Select
          aria-label={pt ? "Estado do pedido" : "Order status"}
          value={state}
          options={[
            { value: "", label: pt ? "Todos os estados" : "All statuses" },
            ...Object.entries(orderStates).map(([value, [local, english]]) => ({
              value,
              label: pt ? local : english,
            })),
          ]}
          onChange={(value) => {
            setState(value);
            setPage(1);
          }}
        />
      </Flex>
      {query.isError && (
        <Alert
          showIcon
          type="error"
          message={
            pt
              ? "Não foi possível carregar os pedidos."
              : "Orders could not be loaded."
          }
        />
      )}
      <Table<Order>
        rowKey="id"
        loading={query.isPending}
        pagination={false}
        dataSource={result.data?.data}
        scroll={{ x: 900 }}
        locale={{ emptyText: pt ? "Nenhum pedido" : "No orders" }}
        columns={[
          {
            title: pt ? "Pedido" : "Order",
            dataIndex: "id",
            render: (id: string) => <code>{id}</code>,
          },
          {
            title: pt ? "Data" : "Date",
            dataIndex: "createdAt",
            render: (value: string) => dateTime(value, lang),
          },
          {
            title: pt ? "Estado" : "Status",
            dataIndex: "state",
            render: (value: Order["state"]) =>
              orderStates[value]?.[pt ? 0 : 1] ?? value,
          },
          {
            title: pt ? "Risco" : "Risk",
            dataIndex: "risk",
            render: (value: Order["risk"]) => (
              <Tag color={value === "REVIEW" ? "gold" : "default"}>
                {riskStates[value]?.[pt ? 0 : 1] ?? value}
              </Tag>
            ),
          },
          {
            title: "Total",
            dataIndex: "totalMinor",
            align: "right",
            render: money,
          },
          {
            title: pt ? "Pago" : "Paid",
            dataIndex: "paidMinor",
            align: "right",
            render: money,
          },
          {
            title: pt ? "Estornado" : "Refunded",
            dataIndex: "refundedMinor",
            align: "right",
            render: money,
          },
          {
            render: (_, row) =>
              BigInt(row.paidMinor) > 0n && (
                <Button onClick={() => setDisputeOrder(row.id)}>
                  {pt ? "Disputas" : "Disputes"}
                </Button>
              ),
          },
        ]}
      />
      <Drawer
        title={pt ? "Disputas" : "Disputes"}
        open={Boolean(disputeOrder)}
        onClose={() => setDisputeOrder(undefined)}
        size="large"
        destroyOnHidden
      >
        {disputeOrder && (
          <OrderDisputes
            key={disputeOrder}
            orderId={disputeOrder}
            lang={lang}
          />
        )}
      </Drawer>
      <PageControls
        lang={lang}
        page={page}
        next={result.data?.hasNext}
        onChange={setPage}
      />
    </>
  );
}

function Inventory({ lang }: { lang: Language }) {
  const pt = lang === "pt";
  const [page, setPage] = useState(1);
  const { result, query } = useCustom<{ data: Item[]; hasNext: boolean }>({
    url: `/v1/admin/inventory?page=${page}`,
    method: "get",
    queryOptions: { retry: false },
  });
  return (
    <>
      {query.isError && (
        <Alert
          showIcon
          type="error"
          message={
            pt
              ? "Não foi possível carregar o estoque."
              : "Inventory could not be loaded."
          }
        />
      )}
      <Table<Item>
        rowKey="id"
        loading={query.isPending}
        pagination={false}
        dataSource={result.data?.data}
        scroll={{ x: 560 }}
        locale={{ emptyText: pt ? "Nenhum item" : "No items" }}
        columns={[
          { title: "SKU", dataIndex: "code" },
          {
            title: pt ? "Produto" : "Product",
            dataIndex: pt ? "name" : "nameEn",
          },
          {
            title: pt ? "Físico" : "On hand",
            dataIndex: "physical",
            align: "right",
          },
          {
            title: pt ? "Reservado" : "Reserved",
            dataIndex: "reserved",
            align: "right",
          },
          {
            title: pt ? "Disponível" : "Available",
            dataIndex: "available",
            align: "right",
          },
        ]}
      />
      <PageControls
        lang={lang}
        page={page}
        next={result.data?.hasNext}
        onChange={setPage}
      />
    </>
  );
}

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <Panel title={title}>
      {(lang) => (
        <section className="panel">
          <Tabs
            items={[
              {
                key: "orders",
                label: lang === "pt" ? "Pedidos" : "Orders",
                children: <Orders lang={lang} />,
              },
              {
                key: "inventory",
                label: lang === "pt" ? "Estoque" : "Inventory",
                children: <Inventory lang={lang} />,
              },
              {
                key: "sales",
                label: lang === "pt" ? "Vendas" : "Sales",
                children: <Sales lang={lang} />,
              },
            ]}
          />
        </section>
      )}
    </Panel>,
  );
