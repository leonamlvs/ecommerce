"use client";

import { useEffect, useState } from "react";

export default function StorefrontError({ reset }: { reset: () => void }) {
  const [english, setEnglish] = useState(false);
  useEffect(() => {
    setEnglish(new URLSearchParams(location.search).get("lang") === "en");
  }, []);
  return (
    <main className="shell purchase" lang={english ? "en" : "pt-BR"}>
      <h1>
        {english
          ? "The store is temporarily unavailable."
          : "A loja está temporariamente indisponível."}
      </h1>
      <button className="button primary" onClick={reset}>
        {english ? "Try again" : "Tentar novamente"}
      </button>
    </main>
  );
}
