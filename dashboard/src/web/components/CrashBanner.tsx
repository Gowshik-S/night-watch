import type { CrashBanner as Banner } from "../../state/selectors.js";

export function CrashBanner({ banner }: { readonly banner: Banner | null }) {
  if (banner === null) return null;
  return (
    <div className={`banner banner-${banner.tone}`} role="status">
      <strong>{banner.title}</strong>
      {banner.detail === null ? null : <span> · {banner.detail}</span>}
    </div>
  );
}
