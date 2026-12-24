import {
  tenderState, type Basket, type PricingPreview, type TradeForm, type TradeRights,
} from "@ezpos/pos-core";
import { Button } from "@/components/ui/button";

const input = "mt-1 block w-full rounded-md border bg-background px-3 py-2";
type Props = {
  form: TradeForm;
  basket: Basket;
  rights: TradeRights;
  preview: PricingPreview | undefined;
  patch: (change: Partial<TradeForm>) => void;
  check: () => void;
};

export function TenderOptions({form, basket, rights, preview, patch, check}: Props) {
  const {canReview, reviewed, total, balance, credit, loyalty, due, gift, giftUsed, points} =
    tenderState(form, basket, rights, preview);
  const multiple = form.action === "tenders";
  const amount = (field: "giftAmount" | "creditAmount" | "loyaltyAmount" | "dueAmount" | "amount", label: string) =>
    <label>{label}
      <input className={input} inputMode="decimal" autoComplete="off" maxLength={12}
        value={form[field] ?? ""} onChange={e => patch({[field]: e.target.value})}/>
    </label>;

  return <>
    {canReview && <fieldset className="grid gap-3 rounded-md border p-3">
      <legend className="px-1 font-medium">Pricing and manager approval</legend>
      <label>Manual VAT % (optional)
        <input className={input} inputMode="decimal" maxLength={6} value={form.vatPercent ?? ""}
          onChange={e => patch({vatPercent: e.target.value})}/>
      </label>
      {basket.items.some(i => i.priceOverride) && <label className="flex items-center gap-2">
        <input type="checkbox" checked={!!form.clearance} onChange={e => patch({clearance: e.target.checked})}/>
        Mark all overridden prices as clearance
      </label>}
      {form.markdownId ? <Button variant="outline" onClick={() => patch({markdownId: 0})}>
        Remove batch offer #{form.markdownId}
      </Button> : null}
      <Button variant="outline" onClick={check}>Review prices and VAT</Button>
      {reviewed && preview ? <>
        <p className="text-xs">Review expires in five minutes.</p>
        <p role="status">Reviewed total {total.toFixed(2)} · VAT {preview.vat.toFixed(2)}
          {preview.usesTaxRules ? " · Business tax rules apply" : ""}</p>
        {preview.markdown && !form.markdownId && <Button variant="outline"
          onClick={() => patch({markdownId: preview.markdown!.id})}>
          Apply batch offer · {preview.markdown.price.toFixed(2)}
        </Button>}
        <p>{preview.belowMinimum ? "Below minimum price. Manager approval required." :
          "For a price, discount or credit exception, enter the reason and a manager PIN."}</p>
      </> : form.vatPercent !== undefined ? <p>Review the new total before entering payment.</p> :
        <p>Review for a batch offer, manual VAT or a manager exception.</p>}
    </fieldset>}
    {multiple && <>
      <p className="font-medium">Total to allocate · {total.toFixed(2)}</p>
      <p>{rights.split ? "Leave unused amounts blank. Card and QR payments use separate verified checkout." :
        "One payment method is available at a time."}</p>
      {gift && amount("giftAmount", "Gift card amount")}
      {gift && giftUsed && <label>Gift card code
        <input className={input} type="password" maxLength={32} autoComplete="off" spellCheck={false}
          value={form.giftCode ?? ""} onChange={e => patch({giftCode: e.target.value})}/>
      </label>}
      {(rights.split || reviewed) && amount("amount", "Cash amount")}
      {credit && amount("creditAmount", "Store credit amount")}
      {loyalty && amount("loyaltyAmount", "Loyalty value")}
      {loyalty && form.loyaltyAmount && <p>{points} points · Each worth {rights.redemption?.rate}</p>}
      {due && amount("dueAmount", "Leave due")}
      <p aria-live="polite" className="font-medium">{balance == null ? "Check amounts" :
        balance < 0 ? "Over by " + (-balance).toFixed(2) : "Remaining " + balance.toFixed(2)}</p>
    </>}
    {reviewed && <>
      <p>Your PIN approves all applicable exceptions on this purchase, including discount, minimum price and credit limit.
        Credit approval requires the Manage customer credit permission (customers.manage_credit).</p>
      <label>Approval reason
        <input className={input} autoComplete="off" maxLength={180} value={form.pricingReason ?? ""}
          onChange={e => patch({pricingReason: e.target.value})}/>
      </label>
      <label>Manager user ID (blank for current manager)
        <input className={input} inputMode="numeric" autoComplete="off" maxLength={12}
          value={form.pricingManagerId ?? ""} onChange={e => patch({pricingManagerId: e.target.value})}/>
      </label>
      <label>Pricing manager PIN
        <input className={input} type="password" inputMode="numeric" autoComplete="off" maxLength={8}
          value={form.pricingPin ?? ""} onChange={e => patch({pricingPin: e.target.value})}/>
      </label>
    </>}
  </>;
}
