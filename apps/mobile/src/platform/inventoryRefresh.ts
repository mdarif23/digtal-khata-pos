import type { Product } from "./counts";

type Page = { items: Product[]; more: boolean };
type Search = (text: string, barcode: boolean, after: number) => Promise<Page>;
type View = { text: string; barcode: boolean; pages: number };

// Keep one poll in flight per reader, even if the user switches searches.
export function inventoryRefresh(search: Search, now = () => performance.now()) {
  let pending = false;
  let retryAt = 0;
  return {
    defer(delay: number) {
      retryAt = Math.max(retryAt, now() + delay);
    },
    watch(
      view: View,
      active: () => boolean,
      update: (result: Page) => void,
      failed: (error: unknown) => void,
    ) {
      let mounted = true;
      const current = () => mounted && active();
      const timer = setInterval(async () => {
        if (pending || now() < retryAt || !current()) return;
        pending = true;
        try {
          // Rebuild the loaded prefix using fresh cursors. Never display half
          // a refresh or replace a paginated list with only its first page.
          const items: Product[] = [];
          let more = false;
          for (let i = 0; i < view.pages; i++) {
            const after = items[items.length - 1]?.id ?? 0;
            const page = await search(view.text, view.barcode, after);
            if (!current()) return;
            items.push(...page.items);
            more = page.more && page.items.length > 0;
            if (!more) break;
          }
          update({ items, more });
        } catch (error) {
          if (current()) failed(error);
        } finally {
          pending = false;
        }
      }, 15000);
      return () => {
        mounted = false;
        clearInterval(timer);
      };
    },
  };
}
