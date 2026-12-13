/**
 * Nova logo - the warm-portal brand mark served from the app's own
 * public assets so the brand never depends on a remote image.
 *
 * The brand kit ships five marks: the light-surface portal
 * (`logo-96.png`), the dark-surface portal (`logo-dark-96.png`), the
 * leafy mark in its pale sage tones (`logo-leafy-96.png`), the evergreen
 * mark in its deep forest tones (`logo-evergreen-96.png`), and the
 * silver-blue moonlight mark (`logo-moonlight-96.png`). We render all of
 * them and let CSS pick one, so the correct mark appears from first paint
 * and keeps following the theme without a React re-render.
 */
import React from "react";

export default function NovaLogo({
  size = 24,
  className = "",
  ariaHidden = true,
}: {
  size?: number;
  className?: string;
  ariaHidden?: boolean;
}) {
  const shared = {
    width: size,
    height: size,
    style: { borderRadius: Math.max(2, Math.round(size * 0.26)) },
    loading: "eager" as const,
    draggable: false,
    alt: ariaHidden ? "" : "Nova logo",
    "aria-hidden": ariaHidden || undefined,
  };

  return (
    <>
      <img
        {...shared}
        src="/logo-96.png"
        className={`${className} dark:hidden nova-logo-default`.trim()}
      />
      <img
        {...shared}
        src="/logo-dark-96.png"
        className={`${className} hidden dark:block nova-logo-default`.trim()}
      />
      <img
        {...shared}
        src="/logo-leafy-96.png"
        loading="lazy"
        className={`${className} nova-logo-leafy`.trim()}
      />
      <img
        {...shared}
        src="/logo-evergreen-96.png"
        loading="lazy"
        className={`${className} nova-logo-evergreen`.trim()}
      />
      <img
        {...shared}
        src="/logo-moonlight-96.png"
        loading="lazy"
        className={`${className} nova-logo-moonlight`.trim()}
      />
    </>
  );
}