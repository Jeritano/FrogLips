/**
 * Keep the page when a file is dropped beside the message box. The browser
 * would open that file in place of the app.
 */
export function ignoreStrayDrops(target: EventTarget = window): void {
  const ignore = (event: Event) => {
    const e = event as DragEvent;
    // Something on the page takes this drop.
    if (e.defaultPrevented) return;
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  };
  target.addEventListener("dragover", ignore);
  target.addEventListener("drop", ignore);
}
