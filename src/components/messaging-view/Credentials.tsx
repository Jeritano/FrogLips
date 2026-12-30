import { ExternalLink } from "lucide-react";
import { api } from "../../lib/tauri-api";
import type { ChannelSpec } from "./channels";

/** Where to get what the channel needs, with a link to its guide. */
export function Credentials({ chan }: { chan: ChannelSpec }) {
  if (!chan.creds) return null;
  return (
    <>
      <div className="msg-section">Get your credentials</div>
      <div className="msg-instr">{chan.creds}</div>
      {chan.guide && (
        <button
          type="button"
          className="msg-link"
          onClick={() => void api.openExternal(chan.guide!.url)}
        >
          {chan.guide.label} <ExternalLink size={13} />
        </button>
      )}
    </>
  );
}
