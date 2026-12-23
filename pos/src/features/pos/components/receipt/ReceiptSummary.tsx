import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SaleReceiptData } from "../../types/receipt.types.js";

type ReceiptSummaryProps = {
  receipt: Pick<SaleReceiptData, "invoiceNumber" | "finalTotal" | "paidAmount" | "deliveryFee" | "change" | "dueAmount">;
  copied: boolean;
  onCopy: () => void;
};

export function ReceiptSummary({ receipt, copied, onCopy }: ReceiptSummaryProps) {
  const { t } = useTranslation();
  return (
    <div className="w-full bg-muted/50 rounded-xl p-4 border space-y-2.5 text-sm">
      <div className="flex items-center justify-between">
        <span className="text-muted-foreground">
          {t("saleSuccess:invoiceNumber", { defaultValue: "Invoice Number:" })}
        </span>
        <button
          type="button"
          onClick={onCopy}
          className="font-mono font-bold flex items-center gap-1.5 hover:text-primary transition-colors cursor-pointer"
          title={t("saleSuccess:clickToCopyInvoice", {
            defaultValue: "Click to copy invoice",
          })}
        >
          <span>{receipt.invoiceNumber}</span>
          {copied ? (
            <Check className="size-3.5 text-emerald-600" />
          ) : (
            <Copy className="size-3.5 text-muted-foreground" />
          )}
        </button>
      </div>

      <div className="flex items-center justify-between">
        <span className="text-muted-foreground">
          {t("saleSuccess:finalTotal", { defaultValue: "Final Total:" })}
        </span>
        <span className="font-mono font-bold text-base text-foreground">
          ৳{receipt.finalTotal.toFixed(2)}
        </span>
      </div>

      {receipt.deliveryFee !== undefined && (
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t("payment:delivery.fee")}</span>
          <span className="font-mono">৳{receipt.deliveryFee.toFixed(2)}</span>
        </div>
      )}
      <div className="flex items-center justify-between text-xs text-muted-foreground pt-1 border-t">
        <span>
          {t("saleSuccess:amountPaid", { defaultValue: "Amount Paid:" })}
        </span>
        <span className="font-mono font-medium text-foreground">
          ৳{receipt.paidAmount.toFixed(2)}
        </span>
      </div>

      {receipt.change > 0 && (
        <div className="flex items-center justify-between text-xs text-emerald-600 font-medium">
          <span>
            {t("saleSuccess:changeDue", {
              defaultValue: "Change Due to Customer:",
            })}
          </span>
          <span className="font-mono font-bold">
            ৳{receipt.change.toFixed(2)}
          </span>
        </div>
      )}

      {receipt.dueAmount > 0 && (
        <div className="flex items-center justify-between text-xs text-red-600 font-semibold">
          <span>
            {t("saleSuccess:outstandingBalance", {
              defaultValue: "Outstanding Balance:",
            })}
          </span>
          <span className="font-mono font-bold">
            ৳{receipt.dueAmount.toFixed(2)}
          </span>
        </div>
      )}
    </div>
  );
}
