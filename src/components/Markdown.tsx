import {
  createRef,
  memo,
  PureComponent,
  useMemo,
  useSyncExternalStore,
} from "react";
import { wrapAgain, wrappedCode } from "../lib/code-wrap";
import {
  getGrammarVersion,
  renderMarkdown,
  renderUserContent,
  setGrammarCacheInvalidator,
  subscribeGrammarLoad,
} from "../lib/markdown";

/** The newest results of `render`, oldest dropped first. */
const CACHE_MAX = 500;
function cached(render: (text: string) => string) {
  const map = new Map<string, string>();
  return {
    get(text: string): string {
      const hit = map.get(text);
      if (hit !== undefined) return hit;
      const html = render(text);
      if (map.size >= CACHE_MAX) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(text, html);
      return html;
    },
    clear: () => map.clear(),
  };
}

const markdownHtml = cached(renderMarkdown);
const userHtml = cached(renderUserContent);

// Code drawn before its highlighter had loaded is drawn again with it.
setGrammarCacheInvalidator(() => {
  markdownHtml.clear();
  userHtml.clear();
});

/** Changes when a code highlighter or the math typesetter finishes loading. */
export function useGrammarVersion(): number {
  return useSyncExternalStore(subscribeGrammarLoad, getGrammarVersion);
}

/**
 * React writes innerHTML again for every new `{ __html }` object, even with the
 * same HTML in it. A pure component keeps the drawn page (and a text selection
 * in it) until the HTML itself changes.
 *
 * It is a class because only a class can look at the old page right before it
 * is replaced: code blocks the user has wrapped are wrapped again in the new
 * one.
 */
class Html extends PureComponent<{ html: string; className?: string }> {
  private readonly ref = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate() {
    return this.ref.current && wrappedCode(this.ref.current);
  }

  componentDidUpdate(
    _props: unknown,
    _state: unknown,
    wrapped: Map<number, string> | null,
  ) {
    if (this.ref.current && wrapped) wrapAgain(this.ref.current, wrapped);
  }

  render() {
    const { html, className } = this.props;
    return (
      <div
        ref={this.ref}
        className={className}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }
}

/** A finished text as markdown. */
export function Markdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  useGrammarVersion();
  return <Html className={className} html={markdownHtml.get(text)} />;
}

/** A user's message: plain text with its code marked up. */
export function UserMarkdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  useGrammarVersion();
  return <Html className={className} html={userHtml.get(text)} />;
}

/** One part of a reply that is still coming in. Not cached: the growing part
 *  has a new text at every paragraph. */
export const LiveMarkdown = memo(function LiveMarkdown({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const version = useGrammarVersion();
  // `version`: drawn again once a highlighter has loaded.
  const html = useMemo(() => renderMarkdown(text), [text, version]);
  return <Html className={className} html={html} />;
});
