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
  OfficePanel,
  officeSections,
  officeActions,
  type OfficeClient,
} from "@ezpos/pos-core";

async function call<T>(body: unknown): Promise<T> {
  try {
    return (await api.post<{ data: T }>("/auth/device/office", body)).data.data;
  } catch (e) {
    throw Error(
      (isAxiosError(e) && e.response?.data?.message) ||
        "Reconnect to check the previous action.",
    );
  }
}
const client: OfficeClient = {
  local: () => call({ action: "local" }),
  menu: () => call({ action: "menu" }),
  list: (section, query, after, period) =>
    call({ action: "list", section, query, after, period }),
  write: (cmd) => call({ ...cmd, key: crypto.randomUUID() }),
  recover: (key) => call({ action: "recover", key }),
};
const input = "block w-full rounded-md border bg-background px-3 py-2 mt-1";
export function OfficeDialog({ blocked }: { blocked: boolean }) {
  const [open, show] = useState(false);
  const [, update] = useReducer((n) => n + 1, 0);
  const [m] = useState(() => new OfficePanel(client, update));
  const { history, menu, section, draft, page, busy, review } = m;
  useEffect(() => {
    void client
      .local()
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
        Reports
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) {
            show(next);
            if (!next) {
              m.start();
              m.search("");
            }
          }
        }}
      >
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Reports and orders</DialogTitle>
            <DialogDescription>
              Connected branch · {menu?.currency} {page?.day ?? menu?.today}
            </DialogDescription>
          </DialogHeader>
          {m.error && (
            <p role="alert" className="text-sm text-destructive">
              {m.error}
            </p>
          )}
          {history.pending ? (
            <Button disabled={busy} onClick={() => void m.recover()}>
              Check previous expense or order
            </Button>
          ) : (
            <>
              {history.last && !draft && (
                <p role="status" className="rounded-md bg-muted p-3 text-sm">
                  Last result · {m.result}
                </p>
              )}
              <fieldset
                disabled={busy || blocked}
                className="grid min-w-0 gap-3 text-sm"
              >
                {draft ? (
                  <>
                    <strong>{officeActions[draft.action]}</strong>
                    {draft.row ? (
                      <p>
                        {draft.row.title} · {draft.row.detail}
                      </p>
                    ) : (
                      <p>
                        Record a bill for today. No money leaves the drawer.
                      </p>
                    )}
                    {m.fields.map((f) => (
                      <label key={f.key}>
                        {f.label}
                        {review ? (
                          <strong className="block break-words">
                            {m.value(f)}
                          </strong>
                        ) : f.options ? (
                          <select
                            className={input}
                            value={m.values[f.key] ?? ""}
                            onChange={(e) => m.change(f.key, e.target.value)}
                          >
                            {f.options.map((o) => (
                              <option key={o.id} value={o.id}>
                                {o.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className={input}
                            maxLength={80}
                            inputMode={f.key === "amount" ? "decimal" : "text"}
                            value={m.values[f.key] ?? ""}
                            onChange={(e) => m.change(f.key, e.target.value)}
                          />
                        )}
                      </label>
                    ))}
                    <div className="flex gap-2">
                      <Button
                        variant="outline"
                        onClick={() => (review ? m.edit() : m.start())}
                      >
                        {review ? "Edit" : "Back"}
                      </Button>
                      <Button onClick={() => void m.confirm()}>
                        {review
                          ? "Confirm " +
                            officeActions[draft.action].toLowerCase()
                          : "Review draft"}
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2">
                      {menu?.sections.map((s) => (
                        <Button
                          size="sm"
                          key={s}
                          variant={section === s ? "default" : "outline"}
                          onClick={() => void m.select(s)}
                        >
                          {officeSections[s]}
                        </Button>
                      ))}
                    </div>
                    {!busy && !menu?.sections.length && (
                      <p>No reports available.</p>
                    )}
                    {section === "day" ? (
                      <>
                        <div className="flex gap-2">
                          {(["today", "yesterday"] as const).map((period) => (
                            <Button
                              size="sm"
                              key={period}
                              variant={
                                m.period === period ? "secondary" : "ghost"
                              }
                              onClick={() => void m.select("day", period)}
                            >
                              {period === "today" ? "Today" : "Yesterday"}
                            </Button>
                          ))}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => void m.find()}
                          >
                            Refresh
                          </Button>
                        </div>
                        <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                          {page?.metrics?.map((metric) => (
                            <div
                              key={metric.label}
                              className="rounded-lg border p-3"
                            >
                              <dt className="text-xs text-muted-foreground">
                                {metric.label}
                              </dt>
                              <dd className="text-lg font-semibold tabular-nums">
                                {metric.unit === "money"
                                  ? metric.value.toFixed(2)
                                  : metric.value}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </>
                    ) : (
                      section && (
                        <>
                          {section === "expenses" && menu?.expense && (
                            <Button onClick={() => m.start("expense")}>
                              Record unpaid expense
                            </Button>
                          )}
                          <div className="flex items-end gap-2">
                            <label className="grow">
                              Search {officeSections[section].toLowerCase()}
                              <input
                                className={input}
                                maxLength={80}
                                value={m.query}
                                onChange={(e) => m.search(e.target.value)}
                              />
                            </label>
                            <Button onClick={() => void m.find()}>Find</Button>
                          </div>
                          {page?.rows.length === 0 && (
                            <p>No matching records.</p>
                          )}
                          {page?.rows.slice(0, 25).map((row) => (
                            <div
                              key={row.id}
                              className="grid gap-2 rounded-lg border p-3"
                            >
                              <strong>{row.title}</strong>
                              <span>{row.detail}</span>
                              {row.actions?.map((action) => (
                                <Button
                                  key={action}
                                  size="sm"
                                  variant="outline"
                                  onClick={() => m.start(action, row)}
                                >
                                  {officeActions[action]}
                                </Button>
                              ))}
                            </div>
                          ))}
                          {page && page.rows.length > 25 && (
                            <Button
                              variant="outline"
                              onClick={() => void m.find(page.rows[24]!.id)}
                            >
                              Next 25
                            </Button>
                          )}
                        </>
                      )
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
