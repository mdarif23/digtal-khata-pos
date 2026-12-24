import { useEffect, useRef, useState, type FormEvent } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ArrowUpRight, CalendarDays, ChevronLeft, ChevronRight, History, LoaderCircle,
  MapPin, MessageSquare, Pencil, Plus, Search, Sparkles, Square, Trash2 } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { useSessionStore, type SessionLocation } from "@/auth/sessionStore";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { assistantApi, assistantDisabled, assistantError, type AssistantUsage, type Chat, type DraftKind, type ScopeSelection } from "./assistant.api";
import { AssistantEvidence, AssistantNotes, scopeLabel } from "./AssistantEvidence";
import { assistantContext } from "./assistantContext";
import { AssistantReview } from "./AssistantReview";
import { AssistantDrafts } from "./AssistantDrafts";

const fresh = { staleTime: 0, gcTime: 0, refetchOnWindowFocus: "always", retry: false } as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const number = (value: number) => value.toLocaleString();

function Usage({ usage }: { usage: AssistantUsage }) {
  const { requests, tokens } = usage;
  const reset = new Date(usage.resetsAt).toLocaleDateString(undefined, { timeZone: "UTC", month: "short", day: "numeric" });
  return <section aria-label="Monthly assistant usage" className="w-full space-y-2 rounded-xl border bg-card px-3.5 py-2.5 sm:w-72">
    <div className="flex justify-between gap-2 text-xs">
      <h2 className="font-semibold">Monthly usage</h2>
      <span className="text-muted-foreground">Resets {reset} UTC</span>
    </div>
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>Questions</span><span className="font-medium tabular-nums text-foreground">{number(requests.used)} / {number(requests.limit)}</span>
    </div>
    <progress aria-label="Questions used" max={Math.max(1, requests.limit)} value={Math.min(requests.used, requests.limit)}
      className="block h-1.5 w-full appearance-none overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary" />
    <div className="flex justify-between gap-2 text-xs text-muted-foreground">
      <span>Mock tokens</span><span className="tabular-nums">{number(tokens.used)} / {number(tokens.limit)}</span>
    </div>
  </section>;
}

function ChatActions({ action, chat, onClose, onSave }: {
  action: "rename" | "delete"; chat: Chat; onClose(): void; onSave(title: string): Promise<void>;
}) {
  const [title, setTitle] = useState(chat.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try { await onSave(title.trim()); }
    catch (err) { setError(assistantError(err, "Unable to update this chat.")); }
    finally { setSaving(false); }
  }

  const remove = action === "delete";
  return <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
    <DialogContent showCloseButton={false}>
      <form onSubmit={(event) => void submit(event)} className="space-y-5">
        <DialogHeader>
          <DialogTitle>{remove ? "Delete chat?" : "Rename chat"}</DialogTitle>
          <DialogDescription>{remove ? "This permanently removes the questions and answers in this chat." : "Choose a title you can find in chat history."}</DialogDescription>
        </DialogHeader>
        {!remove && <div className="space-y-1.5"><label htmlFor="chat-title" className="font-medium">Chat title</label>
          <Input id="chat-title" value={title} maxLength={100} onChange={(event) => setTitle(event.target.value)} required /></div>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant={remove ? "destructive" : "default"} disabled={saving || (!remove && !title.trim())}>
            {remove ? "Delete chat" : "Save title"}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

function AssistantWorkspace({ businessId, userId }: { businessId: number; userId: number }) {
  const sessionVersion = useSessionStore((state) => state.version);
  const locations = useSessionStore((state) => state.locations);
  const activeLocation = useSessionStore((state) => state.activeLocationId);
  const businessWide = useSessionStore((state) => state.permissions.includes("*"));
  const [params, setParams] = useSearchParams();
  const candidate = params.get("chat");
  const [manualReview, setManualReview] = useState(false);
  const reviewOpen = params.get("review") ?? (manualReview ? "new" : null);
  const [draftsOpen, setDraftsOpen] = useState<DraftKind | null>(null);
  const chatId = candidate && uuid.test(candidate) ? candidate : null;
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [scopeMode, setScopeMode] = useState<ScopeSelection["kind"]>("current");
  const [selected, setSelected] = useState<number[]>([]);
  const [draft, setDraft] = useState(() => assistantContext[params.get("context") ?? ""] ?? "");
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [action, setAction] = useState<"rename" | "delete" | null>(null);
  const liveRequest = useRef<AbortController | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const client = useQueryClient();

  const queryPrefix = ["assistant", businessId, userId] as const;
  const usageKey = [...queryPrefix, "usage", sessionVersion] as const;
  const listKey = [...queryPrefix, "list", sessionVersion, page, search] as const;
  const chatKey = [...queryPrefix, "chat", sessionVersion, chatId] as const;
  const usage = useQuery({ ...fresh, queryKey: usageKey, queryFn: ({ signal }) => assistantApi.usage(signal) });
  const accessible = usage.isSuccess;
  const list = useQuery({ ...fresh, queryKey: listKey, enabled: accessible,
    queryFn: ({ signal }) => assistantApi.chats(page, search.trim(), signal) });
  const history = useInfiniteQuery({ ...fresh, queryKey: chatKey, enabled: accessible && chatId !== null,
    initialPageParam: null as number | null,
    queryFn: ({ signal, pageParam }) => assistantApi.chat(chatId!, pageParam, signal),
    getNextPageParam: (last) => last.before });
  const chat = history.isSuccess ? history.data.pages[0]?.chat : undefined;
  const turns = history.isSuccess ? history.data.pages.flatMap((part) => part.turns).reverse() : [];
  const latestId = turns.at(-1)?.id;
  const selectable = locations.filter((location) => location.status === "active");
  const names = new Map(locations.map((location) => [location.id, location.name]));
  const selectedIds = selected.filter((id) => selectable.some((location) => location.id === id));
  const scope: ScopeSelection = scopeMode === "locations" ? { kind: "locations", ids: selectedIds }
    : scopeMode === "business" && !businessWide ? { kind: "current" } : { kind: scopeMode };
  const hasScope = scope.kind === "current" ? activeLocation !== null : scope.kind === "locations" ? selectedIds.length > 0
    : scope.kind === "assigned" ? locations.length > 0 && locations.length <= 50 : true;
  const reviewScope = !hasScope ? undefined : scope.kind === "current" ? { kind: "locations" as const, ids: [activeLocation!] }
    : scope.kind === "assigned" ? { kind: "locations" as const, ids: locations.map((item) => item.id) } : scope;
  const from = params.get("from"), to = params.get("to"), linkedScope = params.get("reviewScope");
  const reviewDates = from && to && [from, to].every((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)) ? { from, to } : undefined;
  const linkedReviewScope = linkedScope === "business" ? { kind: "business" as const }
    : linkedScope && /^\d{1,10}(?:,\d{1,10}){0,49}$/.test(linkedScope) ? { kind: "locations" as const, ids: linkedScope.split(",").map(Number) } : undefined;
  const allowanceUsed = usage.data && (usage.data.requests.used >= usage.data.requests.limit || usage.data.tokens.used >= usage.data.tokens.limit);
  const canSend = accessible && hasScope && !allowanceUsed && !pending && draft.trim().length > 0 && (!chatId || history.isSuccess);

  useEffect(() => () => liveRequest.current?.abort(), []);
  useEffect(() => {
    if ((latestId !== undefined || pending) && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [latestId, pending]);

  function openChat(id: string | null) {
    setParams(id ? { chat: id } : {}, { replace: true });
    setHistoryOpen(false);
    setDraft("");
    setNotice(null);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!canSend || liveRequest.current) return;
    const question = draft.trim();
    const controller = new AbortController();
    liveRequest.current = controller;
    setPending(question);
    setNotice(null);
    let id = chatId;
    try {
      if (!id) {
        const created = await assistantApi.create("New chat", controller.signal);
        id = created.id;
        setParams({ chat: id }, { replace: true });
      }
      await assistantApi.ask(id, question, scope, controller.signal);
      setDraft("");
    } catch (error) {
      if (error && !controller.signal.aborted) setNotice({ text: assistantError(error, "Could not answer the question. You can send it again."), error: true });
      else if (controller.signal.aborted) setNotice({ text: "Response stopped.", error: false });
    } finally {
      await Promise.all([client.invalidateQueries({ queryKey: [...queryPrefix, "list"] }),
        client.invalidateQueries({ queryKey: usageKey }),
        id ? client.invalidateQueries({ queryKey: [...queryPrefix, "chat", sessionVersion, id] }) : Promise.resolve()]);
      liveRequest.current = null;
      setPending(null);
    }
  }

  async function updateChat(title: string) {
    if (!chat) return;
    if (action === "delete") {
      await assistantApi.remove(chat.id);
      openChat(null);
      client.removeQueries({ queryKey: chatKey, exact: true });
    } else if (action === "rename") {
      await assistantApi.rename(chat.id, title);
      await client.invalidateQueries({ queryKey: chatKey });
    }
    setAction(null);
    await client.invalidateQueries({ queryKey: [...queryPrefix, "list"] });
  }

  function selectLocation(location: SessionLocation) {
    setSelected((previous) => previous.includes(location.id) ? previous.filter((id) => id !== location.id) : [...previous, location.id]);
  }

  return <div className="mx-auto w-full max-w-[1480px] space-y-4 px-3 py-4 sm:px-6 lg:px-8">
    <header className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border bg-card px-4 py-4 shadow-xs sm:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
          <Sparkles className="size-5" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Business Assistant</h1>
          <p className="text-sm text-muted-foreground">Ask about your business and check the source reports.</p>
        </div>
      </div>
      {usage.data && !usage.isError && <Usage usage={usage.data} />}
    </header>
    {accessible && draftsOpen && <AssistantDrafts tenantKey={`${businessId}:${userId}:${sessionVersion}`} locations={selectable}
      activeLocation={activeLocation} initial={draftsOpen} onClose={() => setDraftsOpen(null)} />}
    {accessible && reviewOpen && <AssistantReview key={`${reviewOpen}:${from}:${to}:${linkedScope}`} tenantKey={`${businessId}:${userId}:${sessionVersion}`}
      scope={linkedReviewScope ?? reviewScope} names={names} initialDates={reviewDates}
      initial={reviewOpen} onClose={() => { setManualReview(false); if (params.has("review")) {
        const next = new URLSearchParams(params); for (const key of ["review", "reviewScope", "from", "to"]) next.delete(key);
        setParams(next, { replace: true });
      } }} />}

    {usage.isPending ? <p role="status" className="rounded-xl border bg-card p-5 text-sm text-muted-foreground">Checking assistant access…</p>
      : usage.isError ? <div role="alert" className="space-y-3 rounded-xl border bg-card p-5 text-sm">
        <p>{assistantDisabled(usage.error) ? "The Business Assistant is unavailable for this business or account." : "Unable to load the assistant."}</p>
        <Button variant="outline" size="sm" onClick={() => void usage.refetch()}>Check access again</Button>
      </div> : <div className="grid min-w-0 gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
        <Button type="button" variant="outline" className="w-fit lg:hidden" aria-expanded={historyOpen} aria-controls="assistant-history"
          onClick={() => setHistoryOpen(!historyOpen)}><History />Chat history</Button>
        <aside id="assistant-history" aria-label="Chat history" className={cn("flex min-w-0 flex-col gap-3 rounded-2xl border bg-card p-3.5 shadow-xs lg:min-h-[35rem]",
          !historyOpen && "hidden lg:flex")}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Chat history</h2>
            <Button type="button" size="sm" variant="outline" disabled={!!pending} onClick={() => openChat(null)}><Plus />New chat</Button>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input aria-label="Search chats" placeholder="Search chats" className="pl-8" maxLength={100} value={search}
              onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
          </div>
          {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading chats…</p>}
          {list.isError && <div role="alert" className="space-y-2 text-sm"><p>Unable to load chats.</p>
            <Button size="sm" variant="outline" onClick={() => void list.refetch()}>Retry history</Button></div>}
          {list.isSuccess && !list.data.chats.length && <p className="px-1 py-2 text-sm text-muted-foreground">{search ? "No matching chats." : "Your saved chats will appear here."}</p>}
          <ul className="max-h-[28rem] space-y-1 overflow-y-auto">
            {list.isSuccess && list.data.chats.map((item) => <li key={item.id}>
              <button type="button" aria-current={item.id === chatId ? "true" : undefined} disabled={!!pending} onClick={() => openChat(item.id)}
                className={cn("flex w-full min-w-0 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60",
                  item.id === chatId ? "bg-primary/10 text-primary" : "hover:bg-muted")}>
                <MessageSquare className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0"><span className="block truncate text-sm font-medium">{item.title}</span>
                  <span className="block text-xs text-muted-foreground">{new Date(item.updatedAt).toLocaleDateString()}</span></span>
              </button>
            </li>)}
          </ul>
          {(page > 1 || list.data?.hasMore) && <div className="flex items-center justify-between gap-2">
            <Button aria-label="Newer chats" variant="outline" size="icon-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}><ChevronLeft /></Button>
            <span className="text-xs text-muted-foreground">Page {page}</span>
            <Button aria-label="Older chats" variant="outline" size="icon-sm" disabled={!list.data?.hasMore} onClick={() => setPage(page + 1)}><ChevronRight /></Button>
          </div>}
        </aside>

        <section aria-label="Assistant chat" className="flex h-[max(30rem,calc(100dvh_-_21rem))] min-w-0 flex-col overflow-hidden rounded-2xl border bg-card shadow-xs lg:h-[max(31rem,calc(100dvh_-_13rem))]">
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-4 py-3 sm:px-5">
            <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-1">
              <h2 className="truncate text-sm font-semibold">{chat?.title ?? "New chat"}</h2>
              {chat && <div className="flex shrink-0 gap-1">
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Rename chat" disabled={!!pending} onClick={() => setAction("rename")}><Pencil /></Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Delete chat" disabled={!!pending} onClick={() => setAction("delete")}><Trash2 /></Button>
              </div>}
            </div>
            <div className="flex max-w-full flex-wrap gap-1.5">
              <Button size="sm" variant="outline" onClick={() => setManualReview(true)}><CalendarDays />Business reviews</Button>
              <Button size="sm" variant="outline" onClick={() => setDraftsOpen("purchase")}><Pencil />Draft proposals</Button>
            </div>
          </div>

          <div ref={log} role="log" aria-label="Conversation" className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-5 *:shrink-0 sm:px-5" tabIndex={0}>
            {chatId && history.isPending && !pending && <p role="status" className="text-sm text-muted-foreground">Loading conversation…</p>}
            {history.isError && <div role="alert" className="space-y-2 text-sm">
              <p>{assistantError(history.error, "Unable to load this chat.")}</p>
              <Button variant="outline" size="sm" onClick={() => void history.refetch()}>Retry chat</Button>
            </div>}
            {history.hasNextPage && <Button variant="outline" size="sm" className="self-center" disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}>Load earlier messages</Button>}
            {!turns.length && !pending && !history.isError && (!chatId || history.isSuccess) &&
              <div className="my-auto rounded-2xl border border-primary/15 bg-linear-to-br from-primary/10 via-muted/40 to-background p-4 sm:p-6">
                <Sparkles className="mb-3 size-6 text-primary" aria-hidden="true" />
                <h3 className="text-lg font-semibold tracking-tight">What would you like to know?</h3>
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {["How much did I sell today?", "Which products are low on stock?", "Build a report on sales by location last month", "How do I transfer stock?", "Show pricing recommendations", "আজ আমার খরচ কত?"].map((question) =>
                    <button type="button" key={question} onClick={() => { setDraft(question); input.current?.focus(); }}
                      className="flex items-center justify-between gap-2 rounded-lg border bg-background px-3 py-2.5 text-left text-sm hover:border-primary/45 focus-visible:outline-2 focus-visible:outline-ring">
                      <span dir="auto">{question}</span><ArrowUpRight className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                    </button>)}
                </div>
              </div>}
            {turns.map((turn) => turn.restricted ? <p key={turn.id} className="rounded-xl border border-dashed px-4 py-3 text-sm text-muted-foreground">
              This turn is hidden because its report or location is outside your current access.
            </p> : <div key={turn.id} className="min-w-0 space-y-3">
              <p dir="auto" className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-primary/12 px-4 py-2.5 text-sm font-medium">{turn.question}</p>
              <article className="flex min-w-0 items-start gap-2.5 sm:gap-3">
                <span className="mt-0.5 hidden size-8 shrink-0 items-center justify-center rounded-lg bg-primary/12 text-primary sm:flex">
                  <Sparkles className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1 space-y-3 rounded-xl border bg-muted/30 px-3 py-3.5 sm:px-4">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                    <span className="font-semibold text-foreground">Assistant</span><span aria-hidden="true">·</span>
                    <span className="break-words">{scopeLabel(turn.answer.scope, names)}</span>
                  </div>
                  <p dir="auto" className="whitespace-pre-wrap break-words text-sm leading-relaxed">{turn.answer.message}</p>
                  {turn.answer.help && <div className="space-y-2 text-sm">
                    <ol className="list-decimal space-y-1 pl-5">{turn.answer.help.steps.map((step) => <li key={step}>{step}</li>)}</ol>
                    <Link className="text-primary underline" to={turn.answer.help.href}>Open in ezPos</Link>
                  </div>}
                  {turn.answer.scenarioSalesChange !== undefined && <Link className="text-sm text-primary underline"
                    to={`/finance/scenarios?salesChange=${turn.answer.scenarioSalesChange}`}>Open scenario preview</Link>}
                  {turn.answer.draftKind && <Button size="sm" variant="outline" onClick={() => setDraftsOpen(turn.answer.draftKind ?? null)}>Prepare draft</Button>}
                  {!!turn.answer.notes?.length && <AssistantNotes notes={turn.answer.notes} results={turn.answer.results} requestId={turn.answer.requestId} />}
                  {turn.answer.results.map((evidence, index) => <AssistantEvidence key={`${evidence.metric}-${index}`}
                    id={`assistant-${turn.answer.requestId}-${index}`} evidence={evidence} names={names} />)}
                  {chatId && turn.answer.results.some((result) => result.current.status === "available") &&
                    <div className="flex flex-wrap gap-2">{(["csv", "xlsx"] as const).map((format) =>
                      <Button key={format} size="sm" variant="outline" onClick={() => void assistantApi.exportReport(chatId, turn.id, format).catch(() =>
                        setNotice({ text: "Unable to export this report. Check your plan and report access.", error: true }))}>
                        Export {format === "csv" ? "CSV" : "Excel"}</Button>)}</div>}
                </div>
              </article>
            </div>)}
            {pending && <div className="space-y-2.5">
              <p dir="auto" className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-2xl bg-primary/12 px-4 py-2.5 text-sm">{pending}</p>
              <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin" />Checking the reports…</p>
            </div>}
          </div>

          <form onSubmit={(event) => void send(event)} className="shrink-0 space-y-3 border-t bg-background/70 px-4 py-3.5 sm:px-5">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <label htmlFor="assistant-scope" className="inline-flex items-center gap-1.5 text-xs font-medium"><MapPin className="size-4 text-primary" />Location scope</label>
              <select id="assistant-scope" value={scope.kind} disabled={!!pending} onChange={(event) => setScopeMode(event.target.value as ScopeSelection["kind"])}
                className="h-8 max-w-full rounded-md border bg-background px-2 text-xs focus-visible:outline-2 focus-visible:outline-ring">
                <option value="current">Current location</option><option value="assigned">All accessible locations</option>
                <option value="locations">Choose locations</option>{businessWide && <option value="business">Entire business</option>}
              </select>
              {scope.kind === "current" && activeLocation !== null && <span className="break-words text-xs text-muted-foreground">{names.get(activeLocation)}</span>}
              {scope.kind === "business" && <span className="text-xs text-muted-foreground">Includes business-wide reports.</span>}
            </div>
            {scope.kind === "locations" && <fieldset className="max-h-28 space-y-1.5 overflow-auto rounded-lg border px-3 py-2" disabled={!!pending}>
              <legend className="px-1 text-xs font-medium">Choose up to 50 locations</legend>
              {selectable.length ? selectable.map((location) => <label key={location.id} className="mr-4 inline-flex max-w-full items-center gap-1.5 text-xs">
                <input type="checkbox" checked={selectedIds.includes(location.id)} disabled={selectedIds.length >= 50 && !selectedIds.includes(location.id)}
                  onChange={() => selectLocation(location)} className="accent-primary" /><span className="break-words">{location.name}</span>
              </label>) : <p className="text-sm text-muted-foreground">There are no active locations available to select.</p>}
            </fieldset>}
            {!hasScope && <p className="text-xs text-muted-foreground">Choose an available location scope to ask a question.</p>}
            {notice && <p role={notice.error ? "alert" : "status"} className={cn("text-sm", notice.error ? "text-destructive" : "text-muted-foreground")}>{notice.text}</p>}
            {allowanceUsed && <p role="status" className="text-sm text-muted-foreground">This business has reached its monthly assistant allowance.</p>}
            <div className="flex flex-wrap items-end justify-end gap-2 rounded-xl border bg-background p-2 focus-within:ring-2 focus-within:ring-ring/30">
              <label htmlFor="assistant-question" className="sr-only">Question</label>
              <textarea id="assistant-question" ref={input} rows={2} maxLength={2000} value={draft} disabled={!!pending}
                onChange={(event) => setDraft(event.target.value)} placeholder="Ask in English or Bangla…" dir="auto"
                className="min-h-12 min-w-[min(100%,12rem)] flex-1 resize-y bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted-foreground" />
              {pending ? <Button type="button" variant="outline" onClick={() => liveRequest.current?.abort()}><Square />Stop</Button>
                : <Button type="submit" disabled={!canSend}><ArrowUp />Send</Button>}
            </div>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><CalendarDays className="size-3.5" aria-hidden="true" />Include a date range when you want a specific period.</p>
          </form>
        </section>
      </div>}
    {action && chat && <ChatActions key={`${chat.id}-${action}`} action={action} chat={chat} onClose={() => setAction(null)} onSave={updateChat} />}
  </div>;
}

export default function AssistantPage() {
  const businessId = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  if (!businessId || !userId) return <p className="p-6">Sign in to a business to open the assistant.</p>;
  return <AssistantWorkspace key={`${businessId}:${userId}`} businessId={businessId} userId={userId} />;
}
