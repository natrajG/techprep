// Injected on user gesture in Chrome's isolated world; keep this function self-contained.
export function readQuestions() {
  if (location.protocol !== "https:" ||
      document.head.querySelector('meta[name="techprep-assessment"]')?.content !== "allow-ai-answers") {
    throw new Error("This page has not enabled AI answers.");
  }
  const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
  const items = [];
  for (const el of document.querySelectorAll("[data-techprep-question]")) {
    const box = el.getBoundingClientRect();
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
        box.width <= 0 || box.height <= 0 || box.bottom <= 0 || box.right <= 0 ||
        box.top >= height || box.left >= width) continue;
    const partial = box.top < 0 || box.left < 0 || box.bottom > height || box.right > width ||
      el.scrollHeight > el.clientHeight + 1 && el.clientHeight > 0;
    const visual = el.querySelector("canvas,img,svg,video,iframe,object,picture,textarea,select,[contenteditable=true],input:not([type=radio]):not([type=checkbox])");
    const text = partial || visual ? "" : el.innerText.trim();
    items.push(text && text.length <= 3500
      ? { text, unreadable: false }
      : { text: "Cannot answer from text alone (partial, visual, or unreadable question).", unreadable: true });
  }
  if (!items.length) throw new Error("No marked questions are visible in this tab.");
  if (items.length > 24) throw new Error("Too many visible questions. Use a smaller assessment section.");
  return items;
}
