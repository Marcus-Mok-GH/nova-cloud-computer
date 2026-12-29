/**
 * Nova logo - a single fancy "N" served from the app's own public assets
 * so the brand never depends on a remote image.
 *
 * The mark is one bold geometric letter: two stems with the whole letter
 * sheared forward, and the diagonal as a separate accent-coloured slash
 * detached by a clean gap - recognisable as "N" (Nova) at a glance, with
 * no tile, caption or decoration. Transparent artwork, so it sits directly
 * on any surface; every size is the same master downscaled, legible from
 * 1024px down to an 18px header icon.
 *
 * The brand kit ships five colourways: daylight (`logo-96.png`), midnight
 * (`logo-dark-96.png`), leafy (`logo-leafy-96.png`), evergreen
 * (`logo-evergreen-96.png`) and moonlight (`logo-moonlight-96.png`). We
 * render all of them and let CSS pick one, so
 * the correct mark appears from first paint and keeps following the theme
 * without a React re-render. Regenerate with `brand/generate-logo.py`.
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
    // No border radius: the artwork is a transparent letterform with no
    // tile, so rounding would only clip empty corners of the box.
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