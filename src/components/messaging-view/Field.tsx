import type { ReactNode } from "react";

/** One setting: its name and explanation beside its input. */
export function Field({
  name,
  desc,
  children,
}: {
  name?: string;
  desc?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="msg-field">
      <div className="msg-field-meta">
        <div className="msg-field-name">{name}</div>
        {desc && <div className="msg-field-desc">{desc}</div>}
      </div>
      {children}
    </div>
  );
}
