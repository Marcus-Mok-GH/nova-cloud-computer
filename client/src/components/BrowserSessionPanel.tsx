import React, { useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import {
  fetchBrowserRecording,
  RecordingPlaybackError,
} from "@/lib/browserRecordingPlayback";
import { BrowserLivestream } from "./BrowserLivestream";

const UNAVAILABLE_RETRY_WINDOW_MS = 10_000;

export function BrowserSessionPanel({
  recordingId,
  active,
  initialFrame,
}: {
  recordingId: string;
  active: boolean;
  initialFrame?: string;
}) {
  return (
    <RecordingPanel
      key={recordingId}
      recordingId={recordingId}
      active={active}
      initialFrame={initialFrame}
    />
  );
}

function RecordingPanel({
  recordingId,
  active,
  initialFrame,
}: {
  recordingId: string;
  active: boolean;
  initialFrame?: string;
}) {
  const unavailableRetryUntil = useRef<number | null>(null);
  const recording = trpc.browser.recording.useQuery(
    { id: recordingId },
    {
      // Refresh on the pinned-to-history remount even inside the app's
      // default stale window, so final publication is not missed.
      staleTime: 0,
      refetchInterval: query => {
        const status = query.state.data?.status;
        if (status === "pending" || status === "ready") {
          unavailableRetryUntil.current = null;
          return status === "pending" ? 1000 : false;
        }
        if (!active) return false;
        // Start the bounded window at the first missing/unavailable result,
        // which can arrive long after the panel first mounted.
        unavailableRetryUntil.current ??=
          Date.now() + UNAVAILABLE_RETRY_WINDOW_MS;
        return Date.now() < unavailableRetryUntil.current ? 1000 : false;
      },
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: false,
      retry: false,
    }
  );
  const wasActive = useRef(active);
  const { refetch } = recording;
  useEffect(() => {
    // A mounted live row can settle without remounting into history. Fetch
    // once more after finalization even if its last poll was not ready.
    if (!wasActive.current && active) unavailableRetryUntil.current = null;
    if (wasActive.current && !active) {
      unavailableRetryUntil.current = null;
      void refetch();
    }
    if (!active) unavailableRetryUntil.current = null;
    wasActive.current = active;
  }, [active, refetch]);
  const [retryWithBearer, setRetryWithBearer] = useState(false);
  const [blobUrl, setBlobUrl] = useState<string>();
  const objectUrl = useRef<string | undefined>(undefined);
  const [playbackError, setPlaybackError] = useState<string>();
  const pending = recording.data?.status === "pending";
  const live = active || pending;
  const playbackUrl =
    recording.data?.status === "ready"
      ? `/api/browser/recording/${encodeURIComponent(recordingId)}`
      : undefined;
  useEffect(() => {
    if (!retryWithBearer || !playbackUrl) return;
    const controller = new AbortController();
    setBlobUrl(undefined);
    setPlaybackError(undefined);
    void fetchBrowserRecording(recordingId, controller.signal)
      .then(blob => {
        if (controller.signal.aborted) return;
        objectUrl.current = URL.createObjectURL(blob);
        setBlobUrl(objectUrl.current);
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setPlaybackError(
            error instanceof RecordingPlaybackError
              ? error.message
              : "The browser recording could not be loaded."
          );
        }
      });
    return () => {
      controller.abort();
      if (objectUrl.current) {
        URL.revokeObjectURL(objectUrl.current);
        objectUrl.current = undefined;
      }
    };
  }, [retryWithBearer, playbackUrl, recordingId]);
  const loadingFallback = retryWithBearer && !blobUrl && !playbackError;
  const source = retryWithBearer ? blobUrl : playbackUrl;
  const playable = !!source && !playbackError;
  const unavailable = recording.isError || !!playbackError;
  const label = loadingFallback
    ? "Loading authenticated browser recording…"
    : playable
      ? "Recorded browser session"
      : live
        ? "Browser session in progress"
        : recording.isLoading || recording.isFetching
          ? "Loading browser recording…"
          : "Browser recording unavailable";

  return (
    <section
      data-testid="browser-session-panel"
      aria-label="Browser session"
      className="my-1 flex w-full min-w-0 flex-col gap-2"
    >
      <p
        role="status"
        className="px-1 text-xs font-medium text-muted-foreground"
      >
        {label}
      </p>
      {playable ? (
        <video
          key={source}
          src={source}
          controls
          playsInline
          preload="metadata"
          aria-label="Browser session recording"
          onError={() => {
            if (retryWithBearer) {
              if (objectUrl.current) {
                URL.revokeObjectURL(objectUrl.current);
                objectUrl.current = undefined;
              }
              setPlaybackError("The browser recording could not be loaded.");
            } else setRetryWithBearer(true);
          }}
          className="block aspect-[1280/800] w-full rounded-xl border border-foreground/[0.08] bg-card"
        >
          Your browser cannot play this browser session recording.
        </video>
      ) : (
        <>
          {active && <BrowserLivestream active initialFrame={initialFrame} />}
          <p className="px-1 text-xs text-muted-foreground">
            {loadingFallback
              ? "Loading browser recording for authenticated playback…"
              : unavailable
                ? (playbackError ??
                  "The browser recording could not be loaded.")
                : live
                  ? "The recording will be available when this run finishes."
                  : "The browser recording is not available. Try reopening this conversation later."}
          </p>
        </>
      )}
    </section>
  );
}
