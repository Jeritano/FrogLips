import type { PersonaTemplate } from "./presets";

export const SEAT_COLORS = [
  "#22c55e",
  "#3b82f6",
  "#a855f7",
  "#f59e0b",
  "#ef4444",
  "#14b8a6",
];

export const MIN_SEATS = 2;
export const MAX_SEATS = 6;

/** A seat as set up in the editor; `optionKey` stands for its model. */
export interface DraftSeat {
  id: string;
  name: string;
  color: string;
  optionKey: string; // ModelOption.key, or "" if unset
  system: string;
  temperature: number;
}

let seatCounter = 0;
export function newSeat(persona?: PersonaTemplate): DraftSeat {
  // One read of the counter, so id, name and color agree.
  const i = seatCounter++;
  return {
    id: `s${i}-${Date.now()}`,
    name: persona?.name ?? `Seat ${i + 1}`,
    color: SEAT_COLORS[i % SEAT_COLORS.length],
    optionKey: "",
    system: persona?.system ?? "",
    temperature: 0.8,
  };
}

export function isDraftSeatArray(v: unknown): v is DraftSeat[] {
  return (
    Array.isArray(v) &&
    v.every((s) => s && typeof s === "object" && "id" in s && "optionKey" in s)
  );
}

/** The seats plus one more, unless the table is full. */
export function withAddedSeat(seats: DraftSeat[]): DraftSeat[] {
  if (seats.length >= MAX_SEATS) return seats;
  // Number and color from the seats on the table, not from how many seats have
  // ever been made.
  let n = seats.length + 1;
  while (seats.some((x) => x.name === `Seat ${n}`)) n++;
  const color =
    SEAT_COLORS.find((c) => !seats.some((x) => x.color === c)) ??
    SEAT_COLORS[seats.length % SEAT_COLORS.length];
  return [...seats, { ...newSeat(), name: `Seat ${n}`, color }];
}

/**
 * Gives the first seats a preset's personas, keeping each seat's id and model
 * pick, and leaves seats beyond the preset's personas in place.
 */
export function withPersonas(
  seats: DraftSeat[],
  personas: PersonaTemplate[],
): DraftSeat[] {
  const mapped = personas.map((persona, i) => {
    const base = seats[i] ?? newSeat();
    return {
      ...base,
      name: persona.name,
      system: persona.system,
      color: SEAT_COLORS[i % SEAT_COLORS.length],
    };
  });
  // The extra seats are colored by position too, so no two seats share a color.
  const extra = seats.slice(personas.length).map((s, j) => ({
    ...s,
    color: SEAT_COLORS[(personas.length + j) % SEAT_COLORS.length],
  }));
  return [...mapped, ...extra];
}
