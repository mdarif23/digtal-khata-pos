import { useEffect, useReducer, useState } from "react";
import { isAxiosError } from "axios";
import api from "@/api/axios";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  StockPanel,
  stockSummary,
  stockSections,
  stockActions,
  type StockHistory,
  type StockClient,
} from "@ezpos/pos-core";

async function call<T>(body: unknown): Promise<T> {
  try {
    return (await api.post<{ data: T }>("/auth/device/stock", body)).data.data;
  } catch (e) {
    throw Error(
      (isAxiosError(e) && e.response?.data?.message) ||
        "Reconnect to check the original action.",
    );
  }
}
const client: StockClient = {
  local: () => call({ action: "local" }),
  menu: () => call({ action: "menu" }),
  list: (section, query, after) =>
    call({ action: "list", section, query, after }),
  write: (cmd) => call({ ...cmd, key: crypto.randomUUID() }),
  recover: (key) => call({ action: "recover", key }),
};
const input = "block mt-1 w-full rounded-md border bg-background px-3 py-2";
export function StockDialog({ blocked }: { blocked: boolean }) {
  const [open, show] = useState(false);
  const [, update] = useReducer((n) => n + 1, 0);
  const [m] = useState(() => new StockPanel(client, update));
  const { history, options, section, draft, rows, busy, review } = m;
  useEffect(() => {
    void call<StockHistory>({ action: "local" })
      .then((h) => {
        if (h.pending) {
          m.history = h;
          show(true);
        }
      })
      .catch(() => {
        m.error = "Check register storage.";
        update();
      });
  }, [m]);
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={busy || (blocked && !history.pending)}
        onClick={() => {
          show(true);
          void m.open();
        }}
      >
        Stock
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) {
            show(next);
            if (!next) {
              m.edit();
              m.search("");
            }
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Stock and purchases</DialogTitle>
            <DialogDescription>
              Connected branch · Review each draft before posting.
            </DialogDescription>
          </DialogHeader>
          {m.error && (
            <p role="alert" className="text-sm text-destructive">
              {m.error}
            </p>
          )}
          {history.pending ? (
            <Button disabled={busy} onClick={() => void m.recover()}>
              Check previous stock action
            </Button>
          ) : (
            <>
              {history.last && !draft && (
                <p role="status" className="rounded-md bg-muted p-3 text-sm">
                  Last result · {stockSummary(history.last)}
                </p>
              )}
              <fieldset
                disabled={busy || blocked}
                className="grid min-w-0 gap-3 text-sm"
              >
                {draft ? (
                  <>
                    <div>
                      <strong>
                        {stockActions[draft.action]} · {draft.row.name}
                      </strong>
                      <p>{draft.row.detail}</p>
                    </div>
                    {m.fields.map(({ key, label, choices }) => (
                      <label key={key}>
                        {label}
                        {review ? (
                          <strong className="block break-words">
                            {choices?.find(
                              ([id]) => id === draft.values[key],
                            )?.[1] ?? draft.values[key]}
                          </strong>
                        ) : choices ? (
                          <select
                            className={input}
                            value={draft.values[key] ?? ""}
                            onChange={(e) => m.change(key, e.target.value)}
                          >
                            <option value="">Choose</option>
                            {choices.map(([id, name]) => (
                              <option key={id} value={id}>
                                {name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className={input}
                            value={draft.values[key] ?? ""}
                            onChange={(e) => m.change(key, e.target.value)}
                          />
                        )}
                      </label>
                    ))}
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        onClick={() => m.edit(review ? draft : undefined)}
                      >
                        {review ? "Edit" : "Back"}
                      </Button>
                      <Button onClick={() => void m.confirm()}>
                        {review
                          ? "Confirm " +
                            stockActions[draft.action].toLowerCase()
                          : "Review draft"}
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2">
                      {options.sections.map((s) => (
                        <Button
                          size="sm"
                          key={s}
                          variant={section === s ? "default" : "outline"}
                          onClick={() => m.choose(s)}
                        >
                          {stockSections[s]}
                        </Button>
                      ))}
                    </div>
                    {!busy && !options.sections.length && (
                      <p>No stock actions available.</p>
                    )}
                    {section && (
                      <>
                        <label>
                          Product, barcode or reference
                          <input
                            className={input}
                            value={m.query}
                            maxLength={100}
                            onChange={(e) => m.search(e.target.value)}
                          />
                        </label>
                        <Button onClick={() => void m.find()}>Find</Button>
                        {rows?.length === 0 && <p>No matching records.</p>}
                        {rows?.slice(0, 25).map((row) => (
                          <div
                            key={row.id}
                            className="grid gap-2 rounded-md border p-3"
                          >
                            <strong>{row.name}</strong>
                            {row.detail}
                            <div className="flex flex-wrap gap-2">
                              {row.actions.map((action) => (
                                <Button
                                  key={action}
                                  size="sm"
                                  variant="outline"
                                  onClick={() =>
                                    m.edit({ action, row, values: {} })
                                  }
                                >
                                  {stockActions[action]}
                                </Button>
                              ))}
                            </div>
                          </div>
                        ))}
                        {rows && rows.length > 25 && (
                          <Button
                            variant="outline"
                            onClick={() => void m.find(rows[24]!.id)}
                          >
                            Next 25
                          </Button>
                        )}
                      </>
                    )}
                  </>
                )}
              </fieldset>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
