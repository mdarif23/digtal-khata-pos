"use client";
import { createContext, useContext } from "react";
export const Locale = createContext(false);
export const useBn = () => useContext(Locale);
export function Language() {
  const bn = useBn();
  return (
    <button
      className="lang"
      lang={bn ? "en" : "bn"}
      onClick={() => {
        const u = new URL(location.href);
        u.searchParams.set("lang", bn ? "en" : "bn");
        location.assign(u.href);
      }}
    >
      {bn ? "English" : "বাংলা"}
    </button>
  );
}
