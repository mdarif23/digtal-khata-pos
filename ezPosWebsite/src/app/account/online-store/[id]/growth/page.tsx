import { StoreShell } from "@/components/account/store-shell";
import { StoreGrowth } from "@/components/account/store-growth";

// Client-rendered behind auth — excluded from instant-nav prerender.
export const instant = false;

export default function StoreGrowthPage() {
  return (
    <StoreShell>
      <StoreGrowth />
    </StoreShell>
  );
}
