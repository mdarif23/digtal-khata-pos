import React, { useEffect, useState } from "react";
import "./App.css";
import AppRoutes from "./routes/AppRoutes.js";
import { useInitializeApp } from "./hooks/useInitializeApp.js";
import { TooltipProvider } from "./components/ui/tooltip.js";
import { Toaster } from "./components/ui/toast.js";
import { bootstrapSession, SessionPaused } from "./api/axios.js";
import { useSessionStore } from "./auth/sessionStore";

const PublicReceipt = React.lazy(() => import("./features/receipt-share/ReceiptSharePage").then(m => ({ default: m.ReceiptSharePage })));
const CustomerDisplay = React.lazy(() => import("./features/pos/cfd/CfdDisplayPage").then(m => ({ default: m.CfdDisplayPage })));

function App() {
  // Public pages have no cashier session. Only mount their dedicated view,
  // never the authenticated router or its startup queries.
  const path = window.location.pathname;
  if (path === "/cfd" || /^\/receipt\/t\/[^/]+$/.test(path)) {
    return <React.Suspense fallback={<div role="status">Loading…</div>}>
      {path === "/cfd" ? <CustomerDisplay /> : <PublicReceipt />}
    </React.Suspense>;
  }
  return <StaffApp />;
}

function StaffApp() {
  const [pause, setPause] = useState(0);
  const locationId = useSessionStore(s => s.activeLocationId);
  useEffect(() => {
    if (!pause) return;
    const timer = setTimeout(() => window.location.reload(), pause * 1000);
    return () => clearTimeout(timer);
  }, [pause]);
  const [sessionState, setSessionState] = useState<
    "loading" | "ready" | "failed"
  >("loading");

  // Restore the signed-in session from the HttpOnly refresh cookie before
  // rendering. On failure the bootstrap redirects to the website sign-in and
  // the app must NOT mount (otherwise every store call fires without a
  // token and re-triggers redirects).
  useEffect(() => {
    let cancelled = false;
    bootstrapSession()
      .then(() => {
        if (!cancelled) setSessionState("ready");
      })
      .catch((error) => {
        if (!cancelled && error instanceof SessionPaused) setPause(error.seconds);
        if (!cancelled) setSessionState("failed");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Startup data fetches wait until the session bootstrap has restored the
  // token and the active business.
  useInitializeApp(sessionState === "ready" && locationId !== null);

  if (sessionState !== "ready") {
    return (
      <div
        role="status"
        style={{
          display: "flex",
          minHeight: "100vh",
          alignItems: "center",
          justifyContent: "center",
          fontFamily: "sans-serif",
          color: "#64748b",
        }}
      >
        {pause ? "Session temporarily busy. Retrying automatically in " + pause + " seconds." : sessionState === "loading"
          ? "Restoring your session…"
          : "Session could not be restored — redirecting to sign-in…"}
      </div>
    );
  }

  return (
    <>
      <TooltipProvider delay={100}>
        <AppRoutes />
      </TooltipProvider>
      <Toaster />
    </>
  );
}

export default App;
