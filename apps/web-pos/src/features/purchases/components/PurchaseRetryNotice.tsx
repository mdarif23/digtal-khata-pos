import { Button } from "@/components/ui/button";

export function PurchaseRetryNotice({ pending, onRetry }: { pending: boolean; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/40 p-3 text-sm">
      <p role="status">This tab saved a submission that is awaiting confirmation. Retry it to check the original result.</p>
      <Button type="button" variant="outline" disabled={pending} onClick={onRetry}>
        {pending ? "Checking submission…" : "Retry saved submission"}
      </Button>
    </div>
  );
}
