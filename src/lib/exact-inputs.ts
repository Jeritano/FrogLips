/**
 * macOS corrects and capitalizes words as they are typed. The app's one-line
 * boxes take names, paths, addresses and searches, where that turns
 * `bartowski` into `Bartowski`, so it is turned off in them. Boxes for longer
 * text keep it.
 */
export function installExactInputs(): void {
  document.addEventListener("focusin", (e) => {
    const box = e.target;
    if (!(box instanceof HTMLInputElement)) return;
    box.setAttribute("autocorrect", "off");
    box.setAttribute("autocapitalize", "off");
    box.setAttribute("spellcheck", "false");
  });
}
