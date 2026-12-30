import { useCallback, useState } from "react";
import { announce } from "../../lib/announce";
import { errorText } from "../../lib/mcp-servers";
import { api } from "../../lib/tauri-api";
import type { McpToolReview } from "../../types";

/**
 * The tool list of one server, opened to read its full descriptions and
 * schemas and to accept a list that changed. `onBusy` gets the server's name
 * while its answer is on the way, then null.
 */
export function useToolReview({
  refreshServers,
  onBusy,
  onError,
}: {
  refreshServers: () => Promise<void>;
  onBusy: (name: string | null) => void;
  onError: (e: string | null) => void;
}) {
  const [review, setReview] = useState<{
    name: string;
    data: McpToolReview;
  } | null>(null);

  /** Opens a server's list, or closes it when it is the open one. */
  const toggleReview = useCallback(
    async (name: string) => {
      if (review?.name === name) {
        setReview(null);
        return;
      }
      try {
        setReview({ name, data: await api.mcpReviewTools(name) });
      } catch (e) {
        onError(`Couldn't read the tools of '${name}': ${errorText(e)}`);
      }
    },
    [review, onError],
  );

  const acceptReview = useCallback(async () => {
    if (!review) return;
    onBusy(review.name);
    try {
      await api.mcpAcceptTools(review.name, review.data.hash);
      announce(`Accepted the tool list of MCP server ${review.name}`);
      setReview(null);
      await refreshServers();
    } catch (e) {
      onError(`Couldn't accept the tools of '${review.name}': ${errorText(e)}`);
      // The list may have changed again: show what the server has now.
      api
        .mcpReviewTools(review.name)
        .then((data) => setReview({ name: review.name, data }))
        .catch(() => setReview(null));
    } finally {
      onBusy(null);
    }
  }, [review, refreshServers, onBusy, onError]);

  const closeReview = useCallback(() => setReview(null), []);

  return { review, toggleReview, acceptReview, closeReview };
}
