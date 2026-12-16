import React, { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/queryClient.js";
import "./i18n/index.js";
import  "./index.css";
import { StoreAccess } from "./features/hardware/components/StoreAccess";
import App from "./App.js";
import { ThemeProvider } from "./components/theme-provider.js";

function Entry(){
  const [login,setLogin]=React.useState(()=>new URLSearchParams(window.location.search).has("store-login"));
  return login?<StoreAccess onResume={()=>setLogin(false)}/>:<App/>;
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <Entry/>
        </ThemeProvider>
      </QueryClientProvider>
  </StrictMode>
);

// PWA app-shell (Phase 3): a tiny hand-rolled service worker keeps the SPA
// loadable after a refresh while the device is offline (transactions
// themselves live in IndexedDB, not the SW cache).
if (!window.ezposDesktop && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // SW is an enhancement — registration failure never blocks the POS.
    });
  });
}
