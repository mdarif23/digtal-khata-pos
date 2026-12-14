import { useEffect, useState } from "react";
import api from "@/api/axios";
import { Package } from "lucide-react";

export function useMediaUrl(src?: string | null) {
  const [loaded, setLoaded] = useState<{ src: string; url: string }>();
  const managed = src?.startsWith("/media/file/");
  useEffect(() => {
    if (!managed || !src) return;
    const controller = new AbortController();
    let url = "";
    api
      .get<Blob>(src, { responseType: "blob", signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) {
          url = URL.createObjectURL(data);
          setLoaded({ src, url });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoaded({ src, url: "" });
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [managed, src]);
  return managed ? (loaded?.src === src ? loaded?.url : undefined) : src;
}
export function MediaImage({
  src,
  alt,
  className,
}: {
  src?: string | null | undefined;
  alt: string;
  className?: string;
}) {
  const url = useMediaUrl(src);
  const [failed, setFailed] = useState("");
  return url && failed !== url ? (
    <img
      src={url}
      alt={alt}
      className={className}
      loading="lazy"
      onError={() => setFailed(url)}
    />
  ) : (
    <span
      className={
        "grid place-items-center bg-muted text-muted-foreground " + className
      }
    >
      <Package aria-label="No image" className="size-6" />
    </span>
  );
}
