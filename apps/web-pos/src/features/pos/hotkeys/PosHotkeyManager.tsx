import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/index.js";
import { Keyboard } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/common/Kbd";
import {
  dialogBlocksShortcut,
  emitHotkey,
  SHORTCUT_GROUPS,
  useHotkeyAction,
  type PosHotkeyAction,
} from "./hotkeyBus";

/**
 * Centralized POS keyboard manager (Phase 3 — master prompt Feature 3):
 * F1-F8 semantic actions, Escape safety, a ? cheatsheet, and guards that
 * keep shortcuts from firing while typing in inputs or inside dialogs
 * (except the help dialog itself). Browser-reserved combos are avoided —
 * only bare function keys and printable `?` are used, with
 * preventDefault to stop F1 opening browser help.
 *
 * Discoverability: the manager also renders the always-visible ⌨ Shortcuts
 * toolbar button and the grouped help dialog, so a first-time cashier can
 * find every shortcut without knowing ? exists.
 */

function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function available(action: PosHotkeyAction | null, canDiscount: boolean) {
  if (!window.ezposDesktop) return true;
  if (action==="discount") return !!window.ezposDesktop.pricing && canDiscount;
  if (action==="hold-sale" || action==="retrieve-held") return !!window.ezposDesktop.baskets;
  return action!=="customer-request";
}

export function PosHotkeyManager({canDiscount=false}:{canDiscount?:boolean}) {
  const [helpOpen, setHelpOpen] = useState(false);
  const { t } = useTranslation();

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if(event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === "?" && helpOpen && !isTypingTarget(event.target)) {
        event.preventDefault();
        setHelpOpen(false);
        return;
      }
      if (dialogBlocksShortcut(event.target)) return;
      const action = ((): PosHotkeyAction | null => {
        switch (event.key) {
          case "F1":
            return "product-search";
          case "F2":
            return "hold-sale";
          case "F3":
            return "retrieve-held";
          case "F4":
            return "discount";
          case "F5":
            return "customer";
          case "F6":
            return "payment";
          case "F7":
            return "print-receipt";
          case "F8":
            return "barcode-focus";
          case "F9":
            return "customer-request";
          case "?":
            return "shortcuts-help";
          default:
            return null;
        }
      })();

      // The help dialog is driven directly (state in this component).
      if (event.key === "?" && !isTypingTarget(event.target)) {
        event.preventDefault();
        setHelpOpen((v) => !v);
        return;
      }

      if (action === null || !available(action,canDiscount)) return;
      // Typing guard: never hijack printable typing inside fields; bare
      // function keys remain safe even there (cashier muscle memory).
      if (isTypingTarget(event.target) && !event.key.startsWith("F")) return;

      event.preventDefault();
      emitHotkey(action);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [helpOpen,canDiscount]);

  // UI (first-time hint) can open the sheet through the same bus the
  // shortcuts use — no second mechanism to maintain.
  useHotkeyAction("shortcuts-help", () => setHelpOpen(true));

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={t("pos:hotkeys.managerAriaLabel", {
          defaultValue: "Keyboard shortcuts",
        })}
        onClick={() => setHelpOpen(true)}
      >
        <Keyboard className="size-4" aria-hidden="true" />
        <span className="hidden md:inline">
          {t("pos:hotkeys.managerButton", { defaultValue: "Shortcuts" })}
        </span>
        <Kbd keys={["?"]} className="ml-0.5 hidden sm:inline-flex" />
      </Button>

      <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("pos:hotkeys.managerTitle", { defaultValue: "Keyboard shortcuts" })}
            </DialogTitle>
            <DialogDescription>
              {t("pos:hotkeys.managerDescBefore", {
                defaultValue: "Work at the register without touching the mouse. Press",
              })}{" "}
              <Kbd keys={["?"]} />{" "}
              {t("pos:hotkeys.managerDescAfter", {
                defaultValue: "any time to show or hide this sheet.",
              })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {SHORTCUT_GROUPS.map((group) => (
              <section key={group.title}>
                <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t(group.titleKey, { defaultValue: group.title })}
                </h3>
                <ul className="divide-y divide-border overflow-hidden rounded-lg border">
                  {group.items.filter((item) => available(item.action,canDiscount)).map((item) => (
                    <li
                      key={item.label}
                      className="flex items-center justify-between gap-3 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="break-words text-sm font-medium">
                          {t(item.labelKey, { defaultValue: item.label })}
                        </p>
                        {item.description && item.descriptionKey ? (
                          <p className="break-words text-xs text-muted-foreground">
                            {t(item.descriptionKey, {
                              defaultValue: item.description,
                            })}
                          </p>
                        ) : null}
                      </div>
                      <Kbd keys={item.keys} className="shrink-0" />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export { SHORTCUT_GROUPS };
