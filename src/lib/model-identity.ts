/**
 * Which-model-are-you questions.
 *
 * Some models, cloud-routed Ollama tags above all, name another model when
 * asked who they are, so the app tells them. It does so only when the message
 * asks: small models work any identity text into every answer ("What is the
 * capital of France?" got "I'm running as hermes3:8b").
 */
const ASKS = [
  /\b(?:who|what|which)\b[^.?!\n]{0,60}\b(?:are|r)\s+(?:you|u)\b/i,
  /\b(?:who|what)(?:'s|\s+is)\s+this\b[^.?!\n]{0,20}\b(?:model|ai|llm)\b/i,
  /\b(?:what|which)\s+(?:ai|llm|language\s+)?\s*(?:model|version|llm|ai)\b[^.?!\n]{0,40}\b(?:you|this|running|using|talking)\b/i,
  /\byour\s+(?:own\s+)?(?:name|model|version|identity|maker|creator|developer|training)\b/i,
  /\b(?:are|r)\s+(?:you|u)\s+(?:an?\s+|the\s+|really\s+)?(?:ai|llm|bot|robot|human|language\s+model|chat-?\s?gpt|gpt|claude|gemini|deepseek|kimi|llama|qwen|mistral|grok|copilot|gemma)/i,
  /\bwho\s+(?:made|built|trained|created|developed)\s+(?:you|u)\b/i,
  /\b(?:introduce|describe|about)\s+yourself\b/i,
  /\b(?:qui[eé]n\s+eres|qu[eé]\s+modelo|qui\s+es[- ]tu|qui\s+[eê]tes[- ]vous|quel\s+mod[eè]le|wer\s+bist\s+du|welches\s+modell|quem\s+[eé]\s+voc[eê]|chi\s+sei|che\s+modello)\b/i,
];

/** Whether `text` asks the model who or what it is. */
export function asksWhichModel(text: string): boolean {
  return ASKS.some((re) => re.test(text));
}

/** The system line that answers such a question truthfully. */
export function identityPrompt(model: string): string {
  return (
    `If the user asks which model you are: you are "${model}". ` +
    `Give that exact name, and do not claim to be any other model.`
  );
}

/**
 * Sent when a plain chat has no other instructions. With none at all some
 * models play a character: hermes3 answers "hello" with "*looks around
 * confused* ... I don't remember where I am".
 */
export const DEFAULT_PROMPT = "You are a helpful assistant.";
