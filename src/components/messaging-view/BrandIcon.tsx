import { BRAND_ICONS } from "../../lib/brand-icons";
import type { ChannelSpec } from "./channels";

/** The channel's logo, or its letter when there is none. */
export function BrandIcon({ ch, cls }: { ch: ChannelSpec; cls: string }) {
  const path = BRAND_ICONS[ch.id];
  if (path) {
    return (
      <span className={cls} style={{ background: "#ffffff" }}>
        <svg
          viewBox="0 0 24 24"
          width="62%"
          height="62%"
          fill={ch.color}
          aria-hidden="true"
        >
          <path d={path} />
        </svg>
      </span>
    );
  }
  return (
    <span className={cls} style={{ background: ch.color }}>
      {ch.badge}
    </span>
  );
}
