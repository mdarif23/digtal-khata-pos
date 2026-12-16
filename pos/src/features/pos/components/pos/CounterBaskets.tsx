import { useEffect, useRef, useState } from "react";
import { isAxiosError } from "axios";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  createSalePayloadSchema,
  type CreateSalePayload,
} from "../../schemas/cart.schema";

type Line = {
  variantId: number;
  quantity: number;
  label: string;
  uomConversionId: number | null;
  factor: number;
};
type Basket = {
  id: string;
  revision: number;
  state: "waiting" | "claimed";
  kind: "held" | "scanner";
  phone: number | null;
  lines: Line[];
  expires: string;
  disconnected: boolean;
  total: number | null;
};
type Review = Pick<Basket, "id" | "revision" | "lines"> & {
  key: string;
  total: number;
  saleDate: string;
};
const call = async <T,>(data: unknown) =>
  (await api.post<{ data: T }>("/auth/device/register/assist", data)).data.data;
const format = (n: number) => n.toFixed(2);

export function CounterBaskets({
  close,
  pay,
}: {
  close: () => void;
  pay: (payload: CreateSalePayload) => Promise<void>;
}) {
  const [rows, setRows] = useState<Basket[]>([]);
  const [image, setImage] = useState<{ id: string; url: string }>();
  const [review, setReview] = useState<Review>();
  const [cash, setCash] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const fetching = useRef(false);
  async function refresh() {
    const list = await call<Basket[]>({ action: "list" });
    setRows(list);
  }
  async function run(work: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(
        isAxiosError(e)
          ? e.response?.data?.message || "Reconnect and check this basket."
          : "Check the original counter before collecting payment.",
      );
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    if (review) return;
    let active = true;
    async function poll() {
      if (locked.current || fetching.current) return;
      fetching.current = true;
      try {
        const list = await call<Basket[]>({ action: "list" });
        if (active && !locked.current) setRows(list);
      } catch {
        if (active) setError("Reconnect to check the counter baskets.");
      } finally {
        fetching.current = false;
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [review]);
  function update(b: Basket, action: "claim" | "cancel" | "review" | "edit") {
    if (
      action === "cancel" &&
      !window.confirm("Discard this unpaid basket and stop any linked scanner?")
    )
      return;
    void run(async () => {
      const result = await call<Review>({
        action,
        id: b.id,
        revision: b.revision,
      });
      if (action === "review") {
        setCash("");
        setReview(result);
      } else await refresh();
    });
  }
  const due = review?.total ?? 0;
  const valid = /^\d{1,8}(\.\d{0,2})?$/.test(cash) && Number(cash) >= due;
  const lines = (items: Line[]) =>
    items.map((line) => (
      <li
        key={line.variantId + ":" + line.uomConversionId}
        className="flex justify-between gap-3 py-1"
      >
        <span>
          {line.label}
          {line.factor > 1 ? " (" + line.factor + ")" : ""}
        </span>
        <strong>× {line.quantity}</strong>
      </li>
    ));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !locked.current) close();
      }}
    >
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {review ? "Review counter payment" : "Phone baskets"}
          </DialogTitle>
          <DialogDescription>
            Counter {window.ezposDesktop?.terminalId} · Walk-in cash only.
            Collect payment here once.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {review ? (
          <div className="grid gap-4">
            <ul>{lines(review.lines)}</ul>
            <div className="rounded-lg bg-muted p-4">
              <span className="text-sm">
                Server quote · valid for up to 5 minutes
              </span>
              <p className="text-2xl font-bold">Total {format(due)}</p>
            </div>
            <label>
              Cash received
              <input
                className="mt-1 block w-full rounded-md border p-2"
                inputMode="decimal"
                value={cash}
                onChange={(e) => setCash(e.target.value)}
              />
            </label>
            <div className="flex items-center justify-between">
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => setCash(format(due))}
              >
                Exact cash
              </Button>
              <strong>Change {valid ? format(Number(cash) - due) : "—"}</strong>
            </div>
            <Button
              disabled={busy || !valid}
              onClick={() =>
                void run(async () => {
                  const payload = createSalePayloadSchema.parse({
                    idempotencyKey: review.key,
                    saleDate: new Date(review.saleDate),
                    reviewedTotal: due,
                    customerId: null,
                    discount: null,
                    vatPercent: 0,
                    items: review.lines.map(
                      ({ variantId, quantity, uomConversionId }) => ({
                        variantId,
                        quantity,
                        uomConversionId,
                        unitPrice: 0,
                        discount: null,
                      }),
                    ),
                    payments: [
                      { method: "cash", amount: due, tendered: Number(cash) },
                    ],
                  });
                  try {
                    await pay(payload);
                    close();
                  } catch (e) {
                    setReview(undefined);
                    throw e;
                  }
                })
              }
            >
              Confirm counter payment
            </Button>
            <Button
              disabled={busy}
              variant="outline"
              onClick={() => setReview(undefined)}
            >
              Back to baskets
            </Button>
          </div>
        ) : (
          <>
            <div className="flex gap-2">
              {window.ezposDesktop?.counter?.scanner && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const qr = await import("qrcode");
                      const invite = await call<{ code: string; id: string }>({
                        action: "invite",
                      });
                      setImage({
                        id: invite.id,
                        url: await qr.toDataURL(invite.code, {
                          width: 212,
                          margin: 4,
                        }),
                      });
                      await refresh();
                    })
                  }
                >
                  Pair phone scanner
                </Button>
              )}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void run(refresh)}
              >
                Refresh
              </Button>
            </div>
            {!rows.length && (
              <p className="rounded-md bg-muted p-4 text-sm">
                No open baskets. Send a basket from an Android register at this
                branch.
              </p>
            )}
            {rows.map((b) => (
              <article
                key={b.id}
                className="grid gap-3 rounded-lg border p-4 text-sm"
              >
                <div className="flex justify-between gap-2">
                  <strong>
                    {b.kind === "held" ? "Held basket" : "Scanner"} ·{" "}
                    {b.id.slice(0, 8)}
                  </strong>
                  <span>
                    {b.phone ? "Phone #" + b.phone : "Awaiting phone"}{" "}
                    {b.disconnected ? "· disconnected" : ""}
                  </span>
                </div>
                {b.kind === "scanner" && !b.phone && image?.id === b.id && (
                  <>
                    <img
                      alt="Pair this counter"
                      width={212}
                      height={212}
                      src={image.url}
                      className="mx-auto"
                    />
                    <p>
                      Scan in Phone scanner within two minutes. Cancel and pair
                      again if it expires.
                    </p>
                  </>
                )}
                <ul>{lines(b.lines)}</ul>
                <div className="text-muted-foreground">
                  Revision {b.revision} · Expires{" "}
                  {new Date(b.expires).toLocaleTimeString()}
                  {b.total != null ? " · Scanning paused for review" : ""}
                </div>
                <div className="flex flex-wrap gap-2">
                  {b.state === "waiting" ? (
                    <Button disabled={busy} onClick={() => update(b, "claim")}>
                      Claim basket
                    </Button>
                  ) : (
                    <>
                      {!!b.lines.length && (
                        <Button
                          disabled={busy}
                          onClick={() => update(b, "review")}
                        >
                          Get fresh quote
                        </Button>
                      )}
                      {b.total != null &&
                        b.kind === "scanner" &&
                        !b.disconnected && (
                          <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => update(b, "edit")}
                          >
                            Resume scans
                          </Button>
                        )}
                      <Button
                        disabled={busy}
                        variant="outline"
                        onClick={() => update(b, "cancel")}
                      >
                        Discard basket
                      </Button>
                    </>
                  )}
                </div>
              </article>
            ))}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
