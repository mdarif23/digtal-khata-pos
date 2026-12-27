import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  resumeHeldItems,
  useCartStore,
  useHoldCartStore,
} from "@/features/pos/stores/useCartStore";
import { useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";

export function HeldItemsDialog({
  open,
  handleOpenChange,
  restorePricing,
}: {
  restorePricing:(pricing:import("@ezpos/pos-core").BasketPricing)=>void;
  open: boolean;
  handleOpenChange: (open: boolean) => void;
}) {
  const addHoldItemsToCart = useCartStore((s) => s.addHoldItemsToCart);
  const retrieving = useRef(false);
  const [busy, setBusy] = useState(false);
  const occupied = useCartStore((s) => !!s.cart.length);
  const { holdCartItems, removeHoldCart, clearHoldCarts, refreshHolds } =
    useHoldCartStore();

  // Holds live on the server (Module 1): refresh every time the dialog
  // opens so holds from OTHER registers appear.
  useEffect(() => {
    if (open) void refreshHolds();
  }, [open, refreshHolds]);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!retrieving.current) handleOpenChange(next); }}>
      {/* Removed DialogTrigger completely! */}
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Held Carts</DialogTitle>
          <DialogDescription>
            {occupied ? "Finish or hold the current basket before retrieving another." : "Choose a held cart to restore it."}
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-4 no-scrollbar max-h-[50vh] overflow-y-auto px-4">
          {Array.isArray(holdCartItems) && holdCartItems.length > 0 ? (
            holdCartItems.map((cart, index) => (
              <Card
                onClick={() => {
                  // Rebuild cart lines from LIVE catalog data (prices/stock
                  // re-validated at sale time); report unresolvable items.
                  // Packaging-unit holds re-derive their unit/price from the
                  // live sell-units; a missing conversion falls back to the
                  // base unit so resume never breaks.
                  void (async () => {
                    if (retrieving.current || useCartStore.getState().cart.length) return;
                    retrieving.current = true;
                    setBusy(true);
                    try {
                    const { lines, missing } = await resumeHeldItems(
                      cart.items as never,
                    );
                    if (missing.length > 0) {
                      toast.add({
                        type: "error",
                        description: `Not in the current catalog: ${missing.join(", ")}`,
                        priority: "high",
                      });
                      return;
                    }
                    if (lines.length > 0 && !useCartStore.getState().cart.length) {
                      await addHoldItemsToCart(lines, async () => {
                        if (!(await removeHoldCart(cart.id))) {
                          throw Error("Could not claim that hold. Check the current list before continuing.");
                        }
                      });
                      if (cart.pricing) restorePricing(cart.pricing);
                      handleOpenChange(false);
                    }
                    } catch (error) {
                      toast.add({type: "error", priority: "high", title: "Could not restore basket",
                        description: error instanceof Error ? error.message : "Please try again."});
                    } finally {
                      retrieving.current = false;
                      setBusy(false);
                    }
                  })();
                }}
                className="w-full flex flex-col items-center cursor-pointer mb-2 p-2 rounded aria-disabled:opacity-50"
                aria-disabled={occupied || busy}
                key={cart.id}
              >
                <CardContent>
                  <span className="font-bold">{cart.name}</span>
                  <span className="text-sm text-gray-700">{cart.time}</span>
                  <span className="text-sm">{cart.items.length} items</span>
                </CardContent>
              </Card>
            ))
          ) : (
            <Card>
              <CardContent>
                <span>No held carts yet</span>
              </CardContent>
            </Card>
          )}
        </div>

        <DialogFooter>
          <Button
            disabled={busy}
            onClick={() => {
              // Deletes all listed holds shared at this branch.
              if (!window.confirm("Delete ALL held carts? This cannot be undone.")) return;
              void clearHoldCarts().then(() => handleOpenChange(false));
            }}
          >
            Clear Hold Carts
          </Button>
          <DialogClose render={<Button variant="outline">Close</Button>} />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
