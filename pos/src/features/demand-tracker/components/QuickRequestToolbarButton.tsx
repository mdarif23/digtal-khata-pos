import { useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { PackagePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/common/Kbd";
import { PermissionButton } from "@/components/common/PermissionGuard";
import { usePermissions } from "@/hooks/usePermissions.js";
import { useHotkeyAction } from "@/features/pos/hotkeys/hotkeyBus";
import { QuickRequestDialog } from "./QuickRequestDialog.js";

/**
 * POS toolbar entry for the Customer Requested Product dialog (Phase 1).
 * Self-contained on purpose: button + dialog + F9 hotkey subscription live
 * here, so PosPage stays a one-line integration and the hotkey only fires
 * for staff holding demand.request.create (client check is UX shaping —
 * the backend re-verifies every request).
 */
export function QuickRequestToolbarButton() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const allowed = usePermissions().hasPermission("demand.request.create");

  useHotkeyAction("customer-request", () => {
    if (allowed) setOpen(true);
  });

  if (!allowed) return null; // hotkey guard above never opens it either

  return (
    <>
      <PermissionButton
        permission="demand.request.create"
        type="button"
        variant="outline"
        size="sm"
        aria-label={t("pos:demand.toolbarLabel", {
          defaultValue: "Customer requested product",
        })}
        onClick={() => setOpen(true)}
      >
        <PackagePlus className="size-4" aria-hidden="true" />
        <span className="hidden md:inline">
          {t("pos:demand.toolbarButton", {
            defaultValue: "Request",
          })}
        </span>
        <Kbd keys={["F9"]} className="ml-0.5 hidden sm:inline-flex" />
      </PermissionButton>
      <QuickRequestDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
