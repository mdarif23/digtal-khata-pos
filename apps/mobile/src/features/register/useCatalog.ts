import { useRef, useState } from "react";
import type { Reader } from "../../platform/client";
import { scannedUnit, type Variant } from "../../platform/cash";

export function useCatalog(
  api: Pick<NonNullable<Reader["register"]>, "catalog">,
  t: (en: string, bn: string) => string,
  setError: (message: string) => void,
) {
  const [stockChecked, setStockChecked] = useState<number>();
  const [items, setItems] = useState<Variant[]>([]);
  const [more, setMore] = useState(false);
  const [text, setText] = useState("");
  const last = useRef({ q: "", scan: false, paged: false });
  async function search(q: string, scan = false, after = 0) {
    if (!after) {
      setStockChecked(undefined);
      setItems([]);
      setMore(false);
    }
    const result = await api.catalog(q, scan, after);
    if(scan && result.items.length && (result.more || result.items.length!==1 || !scannedUnit(result.items[0])))
      throw Error(t("Check the barcode and unit.","বারকোড ও একক যাচাই করুন।"));
    last.current = { q, scan, paged: !!after };
    if (!after) setStockChecked(Date.now());
    setMore(result.more);
    setItems((old) => (after ? [...old, ...result.items] : result.items));
    if (!result.items.length)
      setError(t("No matching item.", "পণ্য পাওয়া যায়নি।"));
  }
  return { items, setItems, more, setMore, text, setText, last, stockChecked, setStockChecked, search };
}
