// Global test setup (jsdom environment).
//
// jsdom does not implement layout APIs. Components call these for UX only
// (e.g. CommandPalette keeps the selected row visible), so a no-op is the
// faithful stand-in — there is no layout to scroll in a headless DOM.
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}
