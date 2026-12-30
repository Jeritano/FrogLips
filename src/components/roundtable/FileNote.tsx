/** Where a file went, or why something could not be saved or opened. */
export function FileNote({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div className="rt-warn-banner" role="status">
      {text}
    </div>
  );
}
