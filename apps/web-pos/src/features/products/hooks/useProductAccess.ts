import { useQuery } from "@tanstack/react-query";
import api, { onStoreServer } from "@/api/axios";
import { useSessionStore } from "@/auth/sessionStore";

interface AccountAccess {
  user: { id: number };
  businesses: { businessId: number; subscription?: { accessMode: "full" | "read_only" } }[];
}

// The website may have granted a trial or applied a plan while this tab
// was open. Check the active membership without replacing the POS session
// (which would reset other state). The API still authorizes every write.
export function useProductAccess() {
  const businessId = useSessionStore(s => s.businessId);
  const userId = useSessionStore(s => s.user?.id);
  const enabled = !!userId && !!businessId && !window.ezposDesktop && !onStoreServer();
  const access = useQuery({
    queryKey: ["product-write-access", userId, businessId],
    enabled,
    queryFn: async ({ signal }) => {
      const { data } = await api.get<AccountAccess>("/auth/me", { signal, timeout: 8000 });
      const membership = data.user?.id === userId && data.businesses?.find(row => row.businessId === businessId);
      const mode = membership && membership.subscription?.accessMode;
      if (mode !== "full" && mode !== "read_only") throw Error("Product access unavailable.");
      return mode;
    },
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
  });
  return {
    readOnly: enabled && access.data === "read_only",
    failed: enabled && access.isError,
    checking: enabled && access.isFetching,
    refresh: () => { if (enabled) void access.refetch(); },
  };
}
