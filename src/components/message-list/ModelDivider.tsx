/** Marks where a model starts to answer: the first one, or another one. */
export interface Divider {
  label: string;
  tone: "start" | "change";
}

export function ModelDivider({ label, tone }: Divider) {
  return (
    <div className={`model-divider ${tone}`}>
      <span className="model-divider-line" />
      <span className="model-divider-label">
        {tone === "start" ? "Started with" : "Switched to"}{" "}
        <code>{label}</code>
      </span>
      <span className="model-divider-line" />
    </div>
  );
}
