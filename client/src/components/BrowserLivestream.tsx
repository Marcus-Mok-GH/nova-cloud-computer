import React, { useEffect, useRef } from "react";
import { trpc } from "@/lib/trpc";

export function BrowserLivestream({
  active,
  initialFrame,
  onFrame,
}: {
  active: boolean;
  initialFrame?: string;
  onFrame?: (frame: string) => void;
}) {
  const stream = trpc.browser.frame.useQuery(undefined, {
    enabled: active,
    refetchInterval: active ? 1000 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const lastFrame = useRef<string | undefined>(initialFrame);
  const freshFrame = stream.data?.ready ? stream.data.frame : undefined;
  if (freshFrame) lastFrame.current = freshFrame;
  const frame = freshFrame ?? lastFrame.current;
  useEffect(() => {
    if (freshFrame) onFrame?.(freshFrame);
  }, [freshFrame, onFrame]);

  return (
    <div
      data-testid="browser-livestream"
      className="w-full min-w-0 overflow-hidden rounded-xl border border-foreground/[0.08] bg-card shadow-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-foreground/[0.08] px-3 py-2">
        <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
          Live browser
        </span>
        {active && (
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span
              aria-hidden="true"
              className="size-1.5 animate-pulse rounded-full bg-amber-500 motion-reduce:animate-none"
            />
            Live
          </span>
        )}
      </div>
      <div className="aspect-[1280/800] overflow-hidden bg-foreground/[0.03]">
        {frame ? (
          <img
            data-testid="browser-livestream-frame"
            src={frame}
            alt="Desktop browser"
            className="block h-full w-full object-cover"
          />
        ) : (
          <div
            data-testid="browser-livestream-placeholder"
            className="flex h-full items-center justify-center px-3 text-center text-xs text-muted-foreground"
          >
            Connecting to the desktop browser…
          </div>
        )}
      </div>
    </div>
  );
}
