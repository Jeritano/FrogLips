import { useMemo, useState } from "react";
import type { GatewayStatus } from "../../types";
import { BrandIcon } from "./BrandIcon";
import { CHANNELS } from "./channels";

/** The list of channels to pick from, with a search. A dot shows which ones
 *  are running. */
export function ChannelRail({
  selected,
  onSelect,
  statuses,
}: {
  selected: string;
  onSelect: (id: string) => void;
  statuses: GatewayStatus[];
}) {
  const [search, setSearch] = useState("");
  const filtered = useMemo(
    () =>
      CHANNELS.filter((c) =>
        c.name.toLowerCase().includes(search.trim().toLowerCase()),
      ),
    [search],
  );
  const running = (id: string) =>
    statuses.find((s) => s.channel === id)?.running;

  return (
    <div className="msg-rail">
      <input
        className="msg-search"
        placeholder="Search messaging…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <div className="msg-list">
        {filtered.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`msg-chan${c.id === selected ? " is-active" : ""}`}
            onClick={() => onSelect(c.id)}
            data-testid={`msg-chan-${c.id}`}
          >
            <BrandIcon ch={c} cls="msg-chan-icon" />
            <span className="msg-chan-name">{c.name}</span>
            {c.beta && <span className="msg-beta">beta</span>}
            <span className={`msg-dot${running(c.id) ? " on" : ""}`} />
          </button>
        ))}
      </div>
    </div>
  );
}
