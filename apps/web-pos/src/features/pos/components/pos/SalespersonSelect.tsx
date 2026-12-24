import { useQuery } from "@tanstack/react-query";
import { UserCheck } from "lucide-react";
import api from "@/api/axios.js";
import { useSessionStore } from "@/auth/sessionStore";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

interface UserOption {
  userId: number;
  fullName: string;
}

/**
 * Salesperson selector (Phase 5 — Feature 13): attributes new sales to a
 * business member. Persisted per register in localStorage; the payload
 * carries it server-side where membership is validated.
 */
export function SalespersonSelect(props: {
  value: number | null;
  onChange: (userId: number | null) => void;
  label?: string;
  excludedId?: number | null;
}) {
  const location = useSessionStore((state) => state.activeLocationId);
  const business = useSessionStore((state) => state.businessId);
  const userId = useSessionStore((state) => state.user?.id);
  const people = useQuery({
    queryKey: ["commission-salespeople", business, location, userId],
    enabled: business !== null,
    staleTime: 30_000,
    retry: false,
    queryFn: async ({ signal }) => (await api.get<{ data: UserOption[] }>("/commission/salespeople", { signal })).data.data,
  });
  const available = (people.data ?? []).filter((option) => option.userId !== props.excludedId);
  const label = props.label ?? "Salesperson";
  return (
    <div className="flex items-center gap-1.5">
      <UserCheck className="size-4 shrink-0 text-muted-foreground" />
      <Select
        value={props.value !== null ? String(props.value) : undefined}
        onValueChange={(value) =>
          props.onChange(!value || value === "unassigned" ? null : Number(value))
        }
        items={[
          { value: "unassigned", label: "No salesperson" },
          ...available.map((option) => ({
            value: String(option.userId),
            label: option.fullName,
          })),
        ]}
      >
        <SelectTrigger className="h-8 w-40 text-xs" aria-label={label}>
          <SelectValue placeholder={label} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="unassigned">No salesperson</SelectItem>
          {available.map((option) => (
            <SelectItem key={option.userId} value={String(option.userId)}>
              {option.fullName}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
