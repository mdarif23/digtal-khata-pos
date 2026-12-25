import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "@/components/ui/toast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PermissionButton } from "@/components/common/PermissionGuard";
import { formatCurrency, formatDateTime } from "@/lib/format";
import {onStoreServer} from "@/api/axios";
import { isRegisterOnline, recordDrawerOperation } from "@/features/pos/public/shift-operations";
import { RegisterCountHistory } from "./components/RegisterCountHistory";
import { ClosedRegisterReviews } from "./components/ClosedRegisterReviews";
import { RegisterReconciliationSettings } from "./components/RegisterReconciliationSettings";
import { usePermissions } from "@/hooks/usePermissions";
import { createRequestUuid } from "@/lib/createRequestUuid";
import {
  addCashMovementApi,
  closeRegisterApi,
  createRegisterApi,
  getCurrentSessionApi,
  getRegistersApi,
  getSessionApi,
  MOVEMENT_LABELS,
  openRegisterApi,
  type ManualMovementType,
} from "./registers.api";

function extractError(error: unknown, fallback: string): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "response" in error &&
    typeof (error as { response?: { data?: { message?: string } } }).response
      ?.data?.message === "string"
  ) {
    return (error as { response: { data: { message: string } } }).response.data
      .message;
  }
  return fallback;
}

const MOVEMENT_TYPES: ManualMovementType[] = [
  "cash_in",
  "cash_out",
  "safe_deposit",
  "safe_withdrawal",
  "adjustment_in",
  "adjustment_out",
];

/**
 * The operational register screen: the live drawer for the signed-in
 * cashier — overview, cash movements, the counted close, and the session's
 * transaction ledger. The compact header dialog on the POS screen covers
 * the quick path; this page is the full workstation view.
 */
export function RegisterPage() {
  const { hasPermission } = usePermissions();
  const qc = useQueryClient();
  const session = useQuery({
    queryKey: ["register", "current-session"],
    queryFn: () => getCurrentSessionApi(),
    refetchInterval: 15_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  const registers = useQuery({
    queryKey: ["register", "list"],
    queryFn: getRegistersApi,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });

  const [registerId, setRegisterId] = useState<string>("");
  const [openingCash, setOpeningCash] = useState("0");
  const [movementType, setMovementType] = useState<ManualMovementType>("cash_in");
  const [movementAmount, setMovementAmount] = useState("");
  const [movementNote, setMovementNote] = useState("");
  const [countedCash, setCountedCash] = useState("");
  const closeRequest = useRef<{ sessionId: number; id: string } | null>(null);

  // Register creation (the BE contract existed but nothing in the FE
  // called it — a fresh business hit a permanent dead-end empty state).
  const [createOpen, setCreateOpen] = useState(false);
  const [newRegisterName, setNewRegisterName] = useState("");
  const createMutation = useMutation({
    mutationFn: () => createRegisterApi(newRegisterName.trim()),
    onSuccess: (created) => {
      toast.add({
        title: `Register “${created.name}” created.`,
        type: "success",
      });
      setNewRegisterName("");
      setCreateOpen(false);
      invalidate();
    },
    onError: (error) =>
      toast.add({
        title: extractError(error, "Unable to create the register."),
        type: "error",
        priority: "high",
      }),
  });

  const currentSession = session.data ?? null;
  const sessionDetail = useQuery({
    queryKey: ["register", "session", currentSession?.id ?? null],
    queryFn: () => getSessionApi(currentSession!.id),
    enabled: currentSession !== null,
    refetchInterval: 15_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["register"] });
  };

  // Offline drawer (Phase 3): when the device is offline the open/movement/
  // close actions queue as replay-safe ops (client-generated ids) and sync
  // through /api/offline/sync when the connection returns.
  const [offlineSessionId, setOfflineSessionId] = useState<string | null>(null);
  const queueOfflineOp = async (
    kind: "drawer.open" | "drawer.movement" | "drawer.close",
    payload: Record<string, unknown>,
    detail: string,
  ) => {
    const sessionId =
      kind === "drawer.open"
        ? crypto.randomUUID()
        : (offlineSessionId ?? crypto.randomUUID());
    if (kind === "drawer.open") setOfflineSessionId(sessionId);
    await recordDrawerOperation({
      kind,
      payload: { ...payload, clientSessionId: sessionId },
      summary: { total: 0, itemCount: 0, customerName: null },
    });
    toast.add({
      title: `Offline — ${detail} queued and will sync automatically.`,
      type: "info",
      priority: "high",
    });
  };

  const openMutation = useMutation({
    mutationFn: async (input: { registerId: number; openingCash: number }) => {
      if (onStoreServer() && !isRegisterOnline()) throw new Error("Reconnect to the store server for shift operations.");
      if (!onStoreServer() && !navigator.onLine) {
        await queueOfflineOp(
          "drawer.open",
          { registerId: input.registerId, openingCash: input.openingCash },
          "drawer open",
        );
        return null;
      }
      return openRegisterApi(input.registerId, input.openingCash);
    },
    onSuccess: (data) => {
      if (data === null) return; // queued offline
      invalidate();
    },
    onError: (error) =>
      toast.add({
        title: extractError(error, "Unable to open the register."),
        type: "error",
        priority: "high",
      }),
  });

  const movementRetry=useRef<{content:string;key:string}|null>(null);
  const movementMutation = useMutation({
    mutationFn: async (input: {
      sessionId: number;
      type: ManualMovementType;
      amount: number;
      note?: string;
    }) => {
      if (onStoreServer() && !isRegisterOnline()) throw new Error("Reconnect to the store server for shift operations.");
      if (!onStoreServer() && !navigator.onLine) {
        await queueOfflineOp(
          "drawer.movement",
          {
            clientOpId: crypto.randomUUID(),
            type: input.type,
            amount: input.amount,
            note: input.note ?? null,
          },
          "cash movement",
        );
        return null;
      }
      const content=JSON.stringify(input);
      if(movementRetry.current?.content!==content) movementRetry.current={content,key:crypto.randomUUID()};
      return addCashMovementApi(input.sessionId,input.type,input.amount,input.note,{operationId:movementRetry.current.key});
    },
    onSuccess: (data) => {
      if (data === null) return; // queued offline
      movementRetry.current=null;
      setMovementAmount("");
      setMovementNote("");
      invalidate();
    },
    onError: (error) =>
      toast.add({
        title: extractError(error, "Unable to record the movement."),
        type: "error",
        priority: "high",
      }),
  });

  const closeMutation = useMutation({
    mutationFn: async (input: { sessionId: number; countedCash: number }) => {
      if (onStoreServer() && !isRegisterOnline()) throw new Error("Reconnect to the store server for shift operations.");
      if (!onStoreServer() && !navigator.onLine) {
        await queueOfflineOp(
          "drawer.close",
          { countedCash: input.countedCash },
          "drawer close",
        );
        return null;
      }
      if (closeRequest.current?.sessionId !== input.sessionId) closeRequest.current = { sessionId: input.sessionId, id: createRequestUuid() };
      return closeRegisterApi(input.sessionId, input.countedCash, undefined, undefined, closeRequest.current.id);
    },
    onSuccess: (closed) => {
      if (closed === null) return; // queued offline
      closeRequest.current = null;
      const difference = closed.difference ?? 0;
      toast.add({
        title:
          difference === 0
            ? "Register closed — balanced"
            : `Register closed — ${difference > 0 ? "over" : "short"} by ${formatCurrency(Math.abs(difference))}`,
        type: difference === 0 ? "success" : "error",
        priority: "high",
      });
      setCountedCash("");
      invalidate();
    },
    onError: (error) =>
      toast.add({
        title: extractError(error, "Unable to close the register session."),
        type: "error",
        priority: "high",
      }),
  });

  if (session.isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-muted-foreground/80">
        <Spinner className="size-4" /> Loading your register…
      </div>
    );
  }

  if (session.isError && session.data === undefined) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3">
        Unable to check whether your register is open.
        <Button variant="outline" onClick={() => void session.refetch()}>Retry</Button>
      </div>
    );
  }

  const availableRegisters = (registers.data ?? []).filter(
    (r) => r.status === "active" && r.openSession === null,
  );
  const selectedRegister = availableRegisters.find(r => String(r.id) === registerId);
  const blind = !!(sessionDetail.data?.blindCount || currentSession?.blindCount);
  const expected =
    sessionDetail.isError ? null : sessionDetail.data?.expectedCash ?? currentSession?.expectedCash;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Cash Register</h2>
          <p className="text-sm text-muted-foreground">
            {currentSession
              ? `Open at ${currentSession.registerName} · ${currentSession.locationName}${currentSession.terminalName ? ` · ${currentSession.terminalName}` : ""}`
              : "No open session — open a drawer to start taking cash."}
          </p>
        </div>
        {currentSession ? (
          <Badge variant={currentSession.status === "open" ? "default" : "secondary"}>
            {currentSession.status === "open" ? "Session open" : "Closed"}
          </Badge>
        ) : null}
      </div>

      {(session.isError || (currentSession ? sessionDetail.isError : registers.isError)) && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          Unable to refresh the register. Drawer information may be out of date.
          <Button variant="outline" onClick={invalidate}>Retry</Button>
        </div>
      )}
      {hasPermission("settings.edit") && <RegisterReconciliationSettings />}
      {hasPermission("cash_register.manage") && hasPermission("cash_register.view") && <ClosedRegisterReviews />}
      {currentSession === null ? (
        <div className="max-w-md space-y-4 rounded-xl border border-border p-5">
          <div className="grid gap-1.5">
            <Label htmlFor="register-selector">Register</Label>
            <Select
              value={selectedRegister ? registerId : null}
              items={availableRegisters.map(r => ({ value: String(r.id), label: r.name }))}
              onValueChange={(value) => setRegisterId(value ?? "")}
            >
              <SelectTrigger id="register-selector" className="w-full">
                <SelectValue placeholder="Choose a register" />
              </SelectTrigger>
              <SelectContent>
                {availableRegisters.map((register) => (
                  <SelectItem key={register.id} value={String(register.id)}>
                    {register.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {registers.data?.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No registers yet — create one below (registers are unique per
                location).
              </p>
            ) : null}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="register-opening-cash">Opening cash</Label>
            <Input
              id="register-opening-cash"
              type="number"
              min={0}
              value={openingCash}
              onChange={(event) => setOpeningCash(event.target.value)}
            />
          </div>
          <PermissionButton
            permission="cash_register.open"
            disabled={openMutation.isPending || !selectedRegister}
            onClick={() => {
              const amount = Number(openingCash);
              if (!Number.isFinite(amount) || amount < 0) {
                toast.add({
                  title: "Opening cash must be zero or more.",
                  type: "error",
                });
                return;
              }
              openMutation.mutate({ registerId: Number(registerId), openingCash: amount });
            }}
          >
            {openMutation.isPending ? "Opening…" : "Open register"}
          </PermissionButton>
          <PermissionButton
            permission="cash_register.manage"
            variant="outline"
            onClick={() => setCreateOpen(true)}
          >
            + Add register
          </PermissionButton>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-border p-3">
              <div className="text-xs text-muted-foreground">Opening float</div>
              <div className="text-xl font-semibold">
                {formatCurrency(currentSession.openingCash)}
              </div>
            </div>
            <div className="rounded-xl border border-border p-3">
              <div className="text-xs text-muted-foreground">Expected drawer cash</div>
              <div className="text-xl font-semibold">{blind ? "Hidden until close" : expected == null ? "—" : formatCurrency(expected)}</div>
            </div>
            <div className="rounded-xl border border-border p-3">
              <div className="text-xs text-muted-foreground">Cashier</div>
              <div className="truncate text-xl font-semibold">
                {currentSession.userName}
              </div>
            </div>
            <div className="rounded-xl border border-border p-3">
              <div className="text-xs text-muted-foreground">Opened</div>
              <div className="text-sm font-semibold">
                {currentSession.openedAt === null
                  ? "—"
                  : formatDateTime(currentSession.openedAt)}
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-border p-4">
            <Label className="mb-2 block">Cash movement</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={movementType}
                items={MOVEMENT_TYPES.map(value => ({ value, label: MOVEMENT_LABELS[value] }))}
                onValueChange={(value) =>
                  setMovementType(
                    value !== null && (MOVEMENT_TYPES as readonly string[]).includes(value)
                      ? (value as ManualMovementType)
                      : "cash_in",
                  )
                }
              >
                <SelectTrigger className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MOVEMENT_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {MOVEMENT_LABELS[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                type="number"
                min={0}
                placeholder="Amount"
                className="w-32"
                value={movementAmount}
                onChange={(event) => setMovementAmount(event.target.value)}
              />
              <Input
                placeholder="Reason / note (optional)"
                className="min-w-48 flex-1"
                value={movementNote}
                onChange={(event) => setMovementNote(event.target.value)}
              />
              <PermissionButton
                permission="cash_movement.create"
                variant="outline"
                disabled={
                  movementMutation.isPending ||
                  !(Number(movementAmount) > 0)
                }
                onClick={() => {
                  const amount = Number(movementAmount);
                  if (!Number.isFinite(amount) || amount <= 0) {
                    toast.add({
                      title: "Amount must be greater than zero.",
                      type: "error",
                    });
                    return;
                  }
                  movementMutation.mutate({
                    sessionId: currentSession.id,
                    type: movementType,
                    amount,
                    ...(movementNote.trim() !== ""
                      ? { note: movementNote.trim() }
                      : {}),
                  });
                }}
              >
                Record movement
              </PermissionButton>
            </div>
          </div>

          <div className="rounded-xl border border-border p-4">
            <Label className="mb-1 block">Close register</Label>
            <p className="mb-2 text-xs text-muted-foreground">
              {blind ? "Submit the physical count to reveal expected cash." : <>Count the drawer and enter the amount. Expected{" "}
                <span className="font-medium">{expected == null ? "—" : formatCurrency(expected)}</span></>}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="number"
                min={0}
                placeholder="Counted cash"
                className="w-40"
                value={countedCash}
                onChange={(event) => setCountedCash(event.target.value)}
              />
              {!blind && expected != null && countedCash !== "" && Number.isFinite(Number(countedCash)) ? (
                <span className="text-xs text-muted-foreground">
                  Difference:{" "}
                  <span
                    className={
                      Number(countedCash) - expected === 0
                        ? "text-success"
                        : Number(countedCash) - expected > 0
                          ? "text-info"
                          : "text-destructive"
                    }
                  >
                    {formatCurrency(Number(countedCash) - expected)}
                  </span>
                </span>
              ) : null}
              <PermissionButton
                permission="cash_register.close"
                variant="destructive"
                disabled={
                  closeMutation.isPending ||
                  !(Number(countedCash) >= 0) ||
                  countedCash === ""
                }
                onClick={() => {
                  const amount = Number(countedCash);
                  if (!Number.isFinite(amount) || amount < 0) {
                    toast.add({
                      title: "Counted cash must be zero or more.",
                      type: "error",
                    });
                    return;
                  }
                  closeMutation.mutate({
                    sessionId: currentSession.id,
                    countedCash: amount,
                  });
                }}
              >
                {closeMutation.isPending ? "Closing…" : "Close register"}
              </PermissionButton>
            </div>
          </div>

          {!blind && <RegisterCountHistory counts={sessionDetail.data?.counts ?? []} />}
          {!blind && <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5">Type</th>
                  <th className="px-4 py-2.5 text-right">Amount</th>
                  <th className="px-4 py-2.5">Source</th>
                  <th className="px-4 py-2.5">Note</th>
                  <th className="px-4 py-2.5">By</th>
                  <th className="px-4 py-2.5">When</th>
                </tr>
              </thead>
              <tbody>
                {sessionDetail.isLoading ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-muted-foreground/80">
                      <Spinner className="mx-auto size-4" />
                    </td>
                  </tr>
                ) : sessionDetail.isError ? (
                  <tr><td colSpan={6} className="px-4 py-6 text-center">Movements unavailable.</td></tr>
                ) : (sessionDetail.data?.transactions.length ?? 0) === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-6 text-center text-muted-foreground/80">
                      No movements yet — cash sales and refunds land here
                      automatically.
                    </td>
                  </tr>
                ) : (
                  (sessionDetail.data?.transactions ?? []).map((tx) => (
                    <tr key={tx.id} className="border-t border-border">
                      <td className="px-4 py-2.5 font-medium">
                        {MOVEMENT_LABELS[tx.type as ManualMovementType] ?? tx.type}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {formatCurrency(tx.amount)}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {tx.referenceType ?? "—"}
                      </td>
                      <td className="px-4 py-2.5 text-muted-foreground">{tx.note ?? "—"}</td>
                      <td className="px-4 py-2.5">{tx.userName}</td>
                      <td className="px-4 py-2.5 text-muted-foreground">
                        {tx.createdAt === null
                          ? "—"
                          : formatDateTime(tx.createdAt)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>}
        </>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Add register</DialogTitle>
            <DialogDescription>
              Registers are unique per location — the new register is created
              at your active location.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="new-register-name">Register name</Label>
            <Input
              id="new-register-name"
              value={newRegisterName}
              placeholder="e.g. Front counter"
              maxLength={100}
              onChange={(event) => setNewRegisterName(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              disabled={createMutation.isPending || newRegisterName.trim() === ""}
              onClick={() => createMutation.mutate()}
            >
              {createMutation.isPending ? "Creating…" : "Create register"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
