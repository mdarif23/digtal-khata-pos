import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useMediaUrl } from "./MediaImage";
import { action } from "./MediaLibrary";

export function MediaEditor({
  src,
  done,
  close,
}: {
  src: string;
  done: (file: File) => void;
  close: () => void;
}) {
  const url = useMediaUrl(src.replace(/\/medium$/, "/large"));
  const canvas = useRef<HTMLCanvasElement>(null);
  const initial = { angle: 0, flip: false, ratio: 0, scale: 100, x: 50, y: 50 };
  const [edit, set] = useState(initial);
  const [ready, enable] = useState(false);
  useEffect(() => {
    if (!url) return;
    const image = new Image();
    enable(false);
    image.onload = () => {
      const node = canvas.current;
      if (!node) return;
      const rotated = edit.angle % 180 !== 0;
      const w = rotated ? image.height : image.width,
        h = rotated ? image.width : image.height;
      const ratio = edit.ratio || w / h;
      node.width = Math.max(
        1,
        Math.round((Math.min(w, h * ratio) * edit.scale) / 100),
      );
      node.height = Math.max(1, Math.round(node.width / ratio));
      const ctx = node.getContext("2d")!;
      ctx.translate(
        w / 2 - ((w - node.width) * edit.x) / 100,
        h / 2 - ((h - node.height) * edit.y) / 100,
      );
      ctx.scale(edit.flip ? -1 : 1, 1);
      ctx.rotate((edit.angle * Math.PI) / 180);
      ctx.drawImage(image, -image.width / 2, -image.height / 2);
      enable(true);
    };
    image.src = url;
    return () => {
      image.onload = null;
    };
  }, [edit, url]);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-auto">
        <DialogTitle>Edit photo</DialogTitle>
        <DialogDescription>
          Save a new copy for this gallery. Other assignments stay unchanged.
        </DialogDescription>
        <canvas className="h-56 w-full bg-muted object-contain" ref={canvas} />
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Crop preset"
            className={action}
            value={edit.ratio}
            onChange={(e) => set({ ...edit, ratio: Number(e.target.value) })}
          >
            <option value={0}>Original</option>
            <option value={1}>Square</option>
            <option value={0.75}>Portrait</option>
            <option value={1.5}>Landscape</option>
            <option value={0.8}>Store card</option>
          </select>
          <button
            type="button"
            className={action}
            onClick={() => set({ ...edit, angle: edit.angle + 90 })}
          >
            Rotate
          </button>
          <button
            type="button"
            className={action}
            onClick={() => set({ ...edit, flip: !edit.flip })}
          >
            Flip
          </button>
          <button type="button" className={action} onClick={() => set(initial)}>
            Reset
          </button>
        </div>
        {(["scale", "x", "y"] as const).map((k) => (
          <label className="flex justify-between" key={k}>
            {k === "scale"
              ? "Crop size"
              : k === "x"
                ? "Horizontal"
                : "Vertical"}{" "}
            <input
              type="range"
              min={k === "scale" ? 10 : 0}
              max={100}
              value={edit[k]}
              onChange={(e) => set({ ...edit, [k]: Number(e.target.value) })}
            />
          </label>
        ))}
        <button
          type="button"
          className={action}
          disabled={!ready}
          onClick={() =>
            canvas.current?.toBlob(
              (blob) => {
                if (blob)
                  done(new File([blob], "Edited.webp", { type: blob.type }));
              },
              "image/webp",
              0.94,
            )
          }
        >
          Save as copy
        </button>
      </DialogContent>
    </Dialog>
  );
}
