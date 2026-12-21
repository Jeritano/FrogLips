// Global test setup (jsdom environment).
//
// jsdom does not implement layout APIs. Components call these for UX only
// (e.g. CommandPalette keeps the selected row visible), so a no-op is the
// faithful stand-in — there is no layout to scroll in a headless DOM.
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}
// MessageList scrolls its list in an animation frame; jsdom has no
// Element.scrollTo, so the frame would throw after the test and fail the run.
if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
  Element.prototype.scrollTo = function scrollTo() {};
}
if (typeof window !== "undefined" && typeof window.scrollTo !== "function") {
  window.scrollTo = function scrollTo() {};
}
