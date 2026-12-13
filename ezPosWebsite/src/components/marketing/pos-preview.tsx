"use client";
import { useState } from "react";
import { ScanBarcode, Search, Check } from "lucide-react";
import { useBn } from "../locale";
const goods = [
  ["Milk", "দুধ", 90, "#e4f3ff"],
  ["Tea", "চা", 160, "#e3f5e5"],
  ["Rice", "চাল", 75, "#ffeadc"],
  ["Oil", "তেল", 185, "#fff3ce"],
  ["Coffee", "কফি", 320, "#f7e6dc"],
  ["Soap", "সাবান", 60, "#eeeaff"],
] as const;
export function PosPreview() {
  const bn = useBn(),
    [cart, set] = useState([2, 1, 0, 0, 0, 0]);
  const formatter = new Intl.NumberFormat(bn ? "bn-BD" : "en-BD");
  const money = (n: number) => "৳" + formatter.format(n);
  return (
    <figure className="studio">
      <div className="register">
        <aside aria-hidden="true">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span key={i} style={{ backgroundPositionX: -17 * i }} />
          ))}
        </aside>
        <div className="shelf">
          <div className="flex justify-between items-center mb-3">
            <b>{bn ? "নতুন বিক্রয়" : "New sale"}</b>
            <ScanBarcode size={18} />
          </div>
          <div className="flex gap-2 items-center bg-slate-100 p-2 rounded-lg mb-3">
            <Search size={14} />
            {bn ? "পণ্য খুঁজুন" : "Search products"}
          </div>
          <div className="grid grid-cols-3 gap-2">
            {goods.map(([en, bd, price], i) => (
              <button
                key={en}
                aria-pressed={!!cart[i]}
                onClick={() =>
                  set(cart.map((n, j) => (i === j ? (n + 1) % 4 : n)))
                }
              >
                <span
                  aria-hidden="true"
                  className="pack block rounded-lg"
                  style={{
                    backgroundColor: goods[i][3],
                    backgroundPosition: i * 20 + "% center",
                  }}
                />
                <b>{bn ? bd : en}</b> {money(price)}
              </button>
            ))}
          </div>
        </div>
        <div className="basket">
          <b>{bn ? "ঝুড়ি" : "Current sale"}</b>
          {goods.map(([en, bd, price], i) =>
            cart[i] ? (
              <div key={en}>
                <span>
                  {bn ? bd : en} × {cart[i]}
                </span>
                <b>{money(price * cart[i])}</b>
              </div>
            ) : null,
          )}
          <div aria-live="polite">
            <b>{bn ? "মোট" : "Total"}</b>
            <b>{money(cart.reduce((a, n, i) => a + n * goods[i][2], 0))}</b>
          </div>
          <span className="flex items-center justify-center gap-1 bg-indigo-100 text-indigo-900 rounded-lg py-2">
            <Check size={14} />
            {bn ? "নগদ" : "Cash"}
          </span>
        </div>
      </div>
      <figcaption>
        {bn
          ? "নমুনা বিক্রয় · পরিমাণ বদলাতে পণ্য চাপুন"
          : "Illustrative checkout · Tap a product to change quantity"}
      </figcaption>
    </figure>
  );
}
