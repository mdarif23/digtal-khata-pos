"use client";
import { track } from "@/lib/events";
import { useState, useRef } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, ScanBarcode } from "lucide-react";
import { scenes } from "@/lib/scenes";
import { useBn } from "../locale";
import { PosPreview } from "./pos-preview";
export function Scene({ id }: { id: number }) {
  const bn = useBn(),
    s = scenes[id];
  if (!id) return <PosPreview />;
  return (
    <figure className="studio">
      <div className="panel">
        <div className="row">
          <ScanBarcode className="text-indigo-700" />
          <b>ezPos</b>
        </div>
        <h3>{s[+bn]}</h3>
        {s[bn ? 5 : 4].split("|").map((key, i) => (
          <div
            key={i}
            className="flex justify-between gap-3 py-4 border-t border-slate-200"
          >
            <span>{key}</span>
            <b>{s[6].split("|")[i]}</b>
          </div>
        ))}
      </div>
      <figcaption>
        {bn ? "উদাহরণ · নমুনা তথ্য" : "Illustrative preview · Example data"}
      </figcaption>
    </figure>
  );
}
const modesList = [
  ["Physical shop", "দোকান", 1, "physical_only", "grocery"],
  ["Online", "অনলাইন", 14, "online_only", "online-business"],
  ["Shop + online", "উভয়", 4, "omnichannel", "physical-and-online"],
  ["Multiple outlets", "একাধিক শাখা", 15, "physical_only", "multi-branch"],
] as const;
export function Tour({ modes = false }: { modes?: boolean }) {
  const bn = useBn(),
    [index, set] = useState(0),
    id = modes ? modesList[index][2] : index,
    s = scenes[id];
  const visited = useRef(new Set([0]));
  function select(i: number) {
    if (!modes && visited.current.size < scenes.length) {
      visited.current.add(i);
      if (visited.current.size === scenes.length)
        track("product_demo_completed");
    }
    set(i);
    if (modes) sessionStorage.setItem("ez-mode", modesList[i][3]);
  }
  return (
    <div>
      <div className="split">
        <div>
          <span className="tag">
            {modes
              ? bn
                ? "ব্যবসার ধরন"
                : "Selling channels"
              : bn
                ? "নমুনা"
                : "Product tour"}
          </span>
          {modes ? (
            <h2>{bn ? "কীভাবে বিক্রি করেন?" : "How do you sell?"}</h2>
          ) : (
            <h1>{bn ? "দোকানের এক দিন" : "A day in your shop"}</h1>
          )}
          {modes && (
            <div className="tabs">
              {modesList.map((m, i) => (
                <button
                  aria-pressed={i === index}
                  key={m[0]}
                  onClick={() => select(i)}
                >
                  {m[bn ? 1 : 0]}
                </button>
              ))}
            </div>
          )}
          <div aria-live="polite">
            <h3>{s[+bn]}</h3>
            <p className="lead">{s[bn ? 3 : 2]}</p>
          </div>
          {modes ? (
            <div className="row">
              <Link
                prefetch={false}
                className="jump"
                href={"/industries/" + modesList[index][4]}
              >
                {bn ? "বিস্তারিত" : "See workflow"} →
              </Link>
              <Link prefetch={false} href="/demo">
                {bn ? "ডেমো" : "Full tour"} →
              </Link>
            </div>
          ) : (
            <div className="row">
              <button
                className="action light"
                aria-label={bn ? "আগের" : "Previous"}
                onClick={() =>
                  select((index + scenes.length - 1) % scenes.length)
                }
              >
                <ChevronLeft />
              </button>
              {index + 1} / {scenes.length}
              <button
                className="action"
                onClick={() => select((index + 1) % scenes.length)}
              >
                {bn ? "পরবর্তী" : "Next"}
                <ChevronRight />
              </button>
            </div>
          )}
        </div>
        <Scene id={id} />
      </div>
      {!modes && (
        <div className="tabs">
          {scenes.map((s, i) => (
            <button
              key={s[0]}
              aria-pressed={i === index}
              onClick={() => select(i)}
            >
              {s[+bn]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
