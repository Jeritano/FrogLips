// The TOOL prompts need agent mode, which App arms on send for ollama and mlx
// only. The native backend cannot run agent tools: asked "What's in my current
// directory?" it makes a listing up. Native, and a skipped download (backend
// unknown), get plain chat prompts.
const AGENT_SAMPLE_PROMPTS: { title: string; text: string }[] = [
  {
    title: "Summarize the README",
    text: "Summarize the README in this repo.",
  },
  {
    title: "List current directory",
    text: "What's in my current directory?",
  },
  {
    title: "Show recent git history",
    text: "Show me the latest git log.",
  },
];

const CHAT_SAMPLE_PROMPTS: { title: string; text: string }[] = [
  {
    title: "Explain a concept",
    text: "Explain how async/await works in JavaScript, with a small example.",
  },
  {
    title: "Draft something",
    text: "Draft a concise commit message for a bug fix in the login flow.",
  },
  {
    title: "Debug an error",
    text: "Help me debug this error: ",
  },
];

interface Props {
  /** Backend of the downloaded model; undefined when none was downloaded. */
  backend: string | undefined;
  onBack: () => void;
  /** Leave the wizard, with the prompt to put in the composer (or none). */
  onDone: (samplePrompt: string | null) => void;
}

/** Step 3: pick a first prompt, or none. */
export function PromptStep({ backend, onBack, onDone }: Props) {
  const prompts =
    backend === "ollama" || backend === "mlx"
      ? AGENT_SAMPLE_PROMPTS
      : CHAT_SAMPLE_PROMPTS;
  return (
    <div className="setup-wizard-step" data-testid="setup-wizard-step-3">
      <h2>All set — try a prompt</h2>
      <p className="setup-wizard-pitch">
        Click one of these to drop it into the composer (you can edit before
        sending).
      </p>

      <div className="setup-wizard-cards">
        {prompts.map((p) => (
          <button
            key={p.title}
            className="setup-wizard-card"
            data-testid={`setup-wizard-prompt-${p.title.replace(/\s+/g, "-").toLowerCase()}`}
            onClick={() => onDone(p.text)}
          >
            <div className="setup-wizard-card-label">{p.title}</div>
            <div className="setup-wizard-card-desc">{p.text}</div>
          </button>
        ))}
      </div>

      <div className="setup-wizard-nav">
        <button className="setup-wizard-skip" onClick={onBack}>
          Back
        </button>
        <button
          className="setup-wizard-primary"
          onClick={() => onDone(null)}
          data-testid="setup-wizard-done"
        >
          Done
        </button>
      </div>
    </div>
  );
}
