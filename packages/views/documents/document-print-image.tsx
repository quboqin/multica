"use client";

import { useEffect, useState } from "react";
import { useT } from "../i18n";
import "./document-reading.css";

export function DocumentPrintImage({
  create,
  label,
}: {
  create: () => Promise<Blob>;
  label: string;
}) {
  const { t } = useT("issues");
  const [result, setResult] = useState<{
    create: typeof create;
    url?: string;
    failed?: boolean;
  }>();
  useEffect(() => {
    let cancelled = false,
      url: string | undefined;
    const timer = setTimeout(() => {
      void create().then(
        (blob) => {
          if (cancelled) return;
          url = URL.createObjectURL(blob);
          setResult({ create, url });
        },
        () => {
          if (!cancelled) setResult({ create, failed: true });
        },
      );
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [create]);
  const current = result?.create === create ? result : undefined;
  return (
    <div data-document-print-only="" data-document-print-graphic="">
      {current?.url ? (
        <img src={current.url} alt={label} />
      ) : (
        <p>
          {t(($) =>
            current?.failed
              ? $.native_diagram.render_failed
              : $.native_diagram.render_pending,
          )}
        </p>
      )}
    </div>
  );
}
