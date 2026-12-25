import { ownValue } from "./own-key";

/*
 * Code a model left in the chat when the user asked for a file.
 *
 * Small and uncensored models often paste a file's contents into the reply
 * instead of calling write_file. Nothing lands on disk, and without a word
 * about it the run looks finished. These helpers spot that case, for the
 * agent loop (one more try) and for the chat (say so, offer to save it).
 */

export interface CodeBlock {
  lang: string;
  code: string;
  /** False for a block the reply ended in the middle of. */
  closed: boolean;
}

/** What the chat shows under a reply whose code was not written to a file. */
export interface UnsavedCode {
  message: string;
  /** The code to offer for saving; null when there are several blocks. */
  code: string | null;
  filename: string;
}

/** Fewer lines than this is a command or a snippet, not a file. */
const MIN_FILE_LINES = 4;

const COMMAND_LANGS = new Set(["console", "terminal", "output", "text"]);

const LANG_FILE_EXT: Record<string, string> = {
  javascript: "js",
  js: "js",
  typescript: "ts",
  ts: "ts",
  tsx: "tsx",
  jsx: "jsx",
  python: "py",
  py: "py",
  rust: "rs",
  rs: "rs",
  bash: "sh",
  sh: "sh",
  zsh: "sh",
  shell: "sh",
  json: "json",
  css: "css",
  html: "html",
  xml: "xml",
  sql: "sql",
  yaml: "yaml",
  yml: "yml",
  markdown: "md",
  md: "md",
  go: "go",
  java: "java",
  csharp: "cs",
  cs: "cs",
  cpp: "cpp",
  c: "c",
  swift: "swift",
  dockerfile: "dockerfile",
  diff: "diff",
};

/** File extension for a code block's language label; `txt` when unknown. */
export function extensionForLang(lang: string): string {
  return ownValue(LANG_FILE_EXT, lang.toLowerCase()) ?? "txt";
}

/** Fenced code blocks, in order. A fence cut off mid-block counts too. */
export function codeBlocks(text: string): CodeBlock[] {
  const out: CodeBlock[] = [];
  let open: { fence: string; lang: string; lines: string[] } | null = null;
  const close = (closed: boolean) => {
    if (open) out.push({ lang: open.lang, code: open.lines.join("\n"), closed });
    open = null;
  };
  for (const line of text.split("\n")) {
    const m = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (open) {
      const cur: { fence: string; lang: string; lines: string[] } = open;
      if (m && !m[2] && m[1][0] === cur.fence[0] && m[1].length >= cur.fence.length)
        close(true);
      else cur.lines.push(line);
    } else if (m) {
      open = { fence: m[1], lang: m[2], lines: [] };
    }
  }
  close(false);
  return out;
}

/** The blocks long enough to be a file's contents. */
export function fileSizedBlocks(text: string): CodeBlock[] {
  return codeBlocks(text).filter(
    (b) =>
      !COMMAND_LANGS.has(b.lang.toLowerCase()) &&
      b.code.split("\n").filter((l) => l.trim()).length >= MIN_FILE_LINES,
  );
}

const FILE_NAME =
  /(?:^|[\s"'`(/])([\w][\w.-]{0,80}\.(?:py|js|mjs|ts|tsx|jsx|html?|css|json|ya?ml|toml|md|txt|csv|sh|rs|go|java|c|cc|cpp|h|hpp|cs|rb|php|sql|swift|kt|xml|svg|ini|lua))\b/i;
const MAKE =
  /\b(?:write|create|make|build|generate|save|add|edit|update|change|modify|fix|implement|put|code|develop|refactor|convert)\b/i;
const ON_DISK =
  /\b(?:files?|folder|directory|disk|locally|workspace|desktop|save)\b/i;
const PROJECT =
  /\b(?:project|script|app|application|program|game|web ?site|web ?page|page|component|module|class|tests?|tool)\b/i;

/** "How do I save a file in Python?" is a question about files, not for one. */
const QUESTION =
  /^\s*(?:how|what|why|when|where|which|who|explain|describe)\b/i;

/**
 * Whether a request is for something on disk. `loose` also accepts "build me a
 * game" and the like: right in agent mode, where that means files, but in
 * plain chat the user may just want to read the code.
 */
export function asksForFile(userText: string, loose: boolean): boolean {
  if (!MAKE.test(userText) || QUESTION.test(userText)) return false;
  return (
    FILE_NAME.test(userText) ||
    ON_DISK.test(userText) ||
    (loose && PROJECT.test(userText))
  );
}

/** A name for the saved file: the one the user gave, else one by language. */
export function suggestFilename(userText: string, lang: string): string {
  const ext = extensionForLang(lang);
  const named = FILE_NAME.exec(userText)?.[1];
  if (named && (ext === "txt" || named.toLowerCase().endsWith(`.${ext}`)))
    return named;
  return `snippet.${ext}`;
}

const CREATE = /\b(?:create|write|make|build|generate|save)\b/i;
const CHANGE =
  /\b(?:add|edit|update|change|modify|fix|refactor|convert|append|replace|rename)\b/i;
const ELSEWHERE = /[~/\\]|\b(?:folder|directory|desktop|documents|downloads)\b/i;

/**
 * The one new file a request names, or null. Null too when it names a place
 * (the name alone would put the file somewhere else) or asks for a change to a
 * file (a pasted snippet is not the whole file).
 */
export function requestedNewFile(userText: string): string | null {
  if (!asksForFile(userText, false)) return null;
  if (!CREATE.test(userText) || CHANGE.test(userText)) return null;
  if (ELSEWHERE.test(userText)) return null;
  const names = new Set(
    [...userText.matchAll(new RegExp(FILE_NAME.source, "gi"))].map((m) => m[1]),
  );
  return names.size === 1 ? [...names][0] : null;
}

/**
 * The write a reply amounts to when it holds the requested new file as its only
 * file-sized block, complete and of the right type; otherwise null.
 */
export function pastedNewFile(
  reply: string,
  userText: string,
): { path: string; content: string } | null {
  const path = requestedNewFile(userText);
  const blocks = fileSizedBlocks(reply);
  if (!path || blocks.length !== 1 || !blocks[0].closed) return null;
  if (suggestFilename(userText, blocks[0].lang) !== path) return null;
  return { path, content: `${blocks[0].code}\n` };
}

/**
 * Whether an agent's closing reply leaves a requested file unwritten: its
 * contents are pasted in, or a plainly requested file is only talked about. A
 * reply that ends by asking the user something is waiting for an answer.
 */
export function leavesFileUnwritten(reply: string, userText: string): boolean {
  if (fileSizedBlocks(reply).length > 0) return asksForFile(userText, true);
  return asksForFile(userText, false) && !reply.trimEnd().endsWith("?");
}

/**
 * The note for a reply that left a requested file in the chat, or null when
 * there is nothing to say. `mode` is how the reply was made: an agent run, or
 * plain chat with or without a model that could have run as an agent.
 */
export function unsavedCodeNote(args: {
  reply: string;
  userText: string;
  mode: "agent" | "agent-off" | "agent-unavailable";
}): UnsavedCode | null {
  const blocks = fileSizedBlocks(args.reply);
  if (blocks.length === 0) {
    // An agent that only talked about the file. A stopped run's own notice
    // already says that nothing was written.
    return args.mode === "agent" &&
      asksForFile(args.userText, false) &&
      !args.reply.includes("No file was written")
      ? { message: "No file was written.", code: null, filename: "" }
      : null;
  }
  if (!asksForFile(args.userText, args.mode === "agent")) return null;
  const why =
    args.mode === "agent"
      ? "No file was written. The code is only in this chat."
      : args.mode === "agent-off"
        ? "No file was written: Agent mode is off, so the model can only reply in the chat."
        : "No file was written: this model can only reply in the chat. To let a model write files, use one from Ollama or MLX with Agent mode on.";
  const one = blocks.length === 1 ? blocks[0] : null;
  return {
    message: one ? why : `${why} Use Save on a code block to keep it.`,
    code: one ? one.code : null,
    filename: suggestFilename(args.userText, blocks[0].lang),
  };
}
