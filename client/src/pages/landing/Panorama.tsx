import React from "react";

/**
 * A stand-alone golden-hour panorama of the Grand Canyon and rim tavern.
 * The image has no overlay or crop: the tavern and the full sweep of the
 * canyon stay in frame at every width.
 *
 * The band is decorative: the page's meaning does not depend on it, so it
 * carries an empty alt and is skipped by assistive tech rather than described.
 */
export default function Panorama() {
  return (
    <section
      id="panorama"
      aria-hidden="true"
      className="landing-panorama py-6 sm:py-10"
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
          className="block h-auto w-full"
        />
      </picture>
    </section>
  );
}
