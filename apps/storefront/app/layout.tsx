import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./storefront.css";

export const metadata: Metadata = {
  title: "Terreno — Equipamentos para trilha",
  description: "Catálogo de equipamentos para trilha, caminhada e camping.",
};

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR">
      <body>{children}</body>
    </html>
  );
}
