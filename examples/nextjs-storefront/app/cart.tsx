"use client";
import { useState, useEffect } from "react";

type Review = {
  quantity: number;
  total: number;
  quoteToken: string;
  reference: string;
  expires: string;
};
type Ticket = {
  orderId: number;
  proof: string;
  status: string;
  total: number;
  paymentStatus: string;
  invoiceNumber: string;
};
const storage = "ezpos.paper.pending";

export default function Cart({ available }: { available: number }) {
  const [quantity, setQuantity] = useState(1);
  const [quote, setQuote] = useState<Review>();
  const [ticket, setTicket] = useState<Ticket>();
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(storage);
      if (stored) {
        const q = JSON.parse(stored);
        setQuantity(q.quantity);
        setQuote(q);
        setPending(true);
        setError("An order was interrupted. Retry to check the same order.");
      }
    } catch {
      setError("Enable tab storage to allow safe retries.");
    }
  }, []);
  async function send(action: "quote" | "buy" | "track") {
    setBusy(true);
    setError("");
    try {
      if (action === "buy" && quote) {
        sessionStorage.setItem(storage, JSON.stringify(quote));
        setPending(true);
      }
      const response = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          quantity,
          quoteToken: quote?.quoteToken,
          reference: quote?.reference,
          reviewedTotal: quote?.total,
          orderId: ticket?.orderId,
          proof: ticket?.proof,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409 && action === "buy") {
          sessionStorage.removeItem(storage);
          setPending(false);
          setQuote(undefined);
        }
        setError(data.error || "Try again in a moment.");
      } else if (action === "quote") {
        setQuote({ ...data, quantity, reference: crypto.randomUUID() });
      } else {
        setTicket(data);
        sessionStorage.removeItem(storage);
        setPending(false);
      }
    } catch {
      setError(
        "Could not confirm the result. Allow tab storage and retry here.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-busy={busy}>
      {ticket ? (
        <>
          <h2>Order {ticket.invoiceNumber}</h2>
          <p role="status">
            BDT {ticket.total} · Order {ticket.status} · Payment{" "}
            {ticket.paymentStatus}
          </p>
          <button disabled={busy} onClick={() => send("track")}>
            Refresh order status
          </button>
          <a href="/">Start a new cart</a>
        </>
      ) : quote ? (
        <>
          <h2>Review your order</h2>
          <p>{quantity} × notebook · Free delivery</p>
          <p>Cash on delivery · Demo buyer</p>
          <strong>Total BDT {quote.total}</strong>
          <p>
            Quote expires at {new Date(quote.expires).toLocaleTimeString()}.
            Stock is checked again at checkout.
          </p>
          <button disabled={busy} onClick={() => send("buy")}>
            {pending ? "Retry same order" : "Confirm sample order"}
          </button>
          {!pending && (
            <button
              className="secondary"
              disabled={busy}
              onClick={() => setQuote(undefined)}
            >
              Edit cart
            </button>
          )}
        </>
      ) : available ? (
        <>
          <label htmlFor="qty">Cart quantity</label>
          <select
            id="qty"
            value={quantity}
            disabled={busy}
            onChange={(e) => setQuantity(Number(e.target.value))}
          >
            {Array.from({ length: available }, (_, i) => (
              <option key={i}>{i + 1}</option>
            ))}
          </select>
          <button disabled={busy} onClick={() => send("quote")}>
            Review total
          </button>
        </>
      ) : (
        <p>
          Sold out. Reset this sandbox in Account → Integrations, then refresh
          the shop.
        </p>
      )}
      {busy && <p role="status">Checking with ezPos…</p>}
      {error && <p role="alert">{error}</p>}
      {!ticket && !pending && <a href="/">Refresh stock</a>}
    </section>
  );
}
