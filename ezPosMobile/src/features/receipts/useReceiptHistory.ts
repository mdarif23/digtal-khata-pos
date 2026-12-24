import { blankReceiptSearch, receiptQuery, type ReceiptPage, type CounterReceiptDetail } from "@ezpos/pos-core";
import { useState } from "react";
import type { DocumentTools } from "./DocumentActions";

// Keep filters and the last submitted query alive when visiting a linked
// receipt from a quotation. A next page must use the submitted query.
export function useReceiptHistory({ request, run }: Pick<DocumentTools,"request"|"run">) {
  const [history,setHistory]=useState<ReceiptPage>();
  const [filters,setFilters]=useState(blankReceiptSearch);
  const [submitted,setSubmitted]=useState(blankReceiptSearch);
  const [receipt,setReceipt]=useState<CounterReceiptDetail>();
  function lookup(more=false) {
    void run(async()=>{
      const query=more?submitted:filters;
      const before=more && history ? history.items[history.items.length-1].id : undefined;
      const page=await request<ReceiptPage>(receiptQuery(query,before));
      setSubmitted(query);
      setHistory({...page,items:more && history?[...history.items,...page.items]:page.items});
    });
  }
  const open = (id: number) => run(async () => setReceipt(await request<CounterReceiptDetail>({action:"receipt", id})));
  return { receipt, setReceipt, history, setHistory, filters, setFilters, lookup, open };
}
