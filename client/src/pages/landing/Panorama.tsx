import React from "react";

/**
 * A stand-alone golden-hour panorama of the Grand Canyon and rim tavern.
 * Unlike the landing backdrop, this image has no overlay or crop, so the
 * tavern and the full sweep of the canyon stay in frame at every width.
 *
 * The band is decorative: the page's meaning does not depend on it, so it
 * carries an empty alt and is skipped by assistive tech rather than described.
 */
export default function Panorama() {
  return (
    <section
      id="panorama"
      aria-hidden="true"
      className="landing-panorama border-y border-border bg-card"
    >
      <picture>
        <source srcSet="/landing/canyon-tavern.avif" type="image/avif" />
        <img
          src="/landing/canyon-tavern.webp"
          alt=""
          width={1280}
          height={720}
          loading="lazy"
          decoding="async"
          className="mx-auto block h-auto w-full max-w-[1700px]"
        />
      </picture>
    </section>
  );
}
