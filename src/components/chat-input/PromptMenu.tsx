import type { PromptTemplate } from "../../lib/prompt-templates";

/** The saved prompts that match the `/word` being typed. */
export function PromptMenu({
  matches,
  activeIndex,
  onPick,
  onHover,
}: {
  matches: PromptTemplate[];
  activeIndex: number;
  onPick: (t: PromptTemplate) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div
      className="prompt-autocomplete"
      data-testid="prompt-autocomplete"
      role="listbox"
    >
      {matches.map((t, i) => (
        <div
          key={t.id}
          role="option"
          aria-selected={i === activeIndex}
          data-testid={`prompt-option-${t.trigger}`}
          className={`prompt-autocomplete-item ${i === activeIndex ? "active" : ""}`}
          onMouseDown={(e) => {
            // Keeps the focus in the message box: losing it closes the menu
            // before the click counts.
            e.preventDefault();
            onPick(t);
          }}
          onMouseEnter={() => onHover(i)}
        >
          <code className="prompt-autocomplete-trigger">/{t.trigger}</code>
          <span className="prompt-autocomplete-name">{t.name}</span>
          {t.builtIn === false && (
            <span className="prompt-autocomplete-tag">custom</span>
          )}
        </div>
      ))}
    </div>
  );
}
