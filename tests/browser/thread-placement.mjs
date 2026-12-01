// Seeds a journey's thread placement before the app first reads it. It seeds
// once, so a choice made during the journey survives reloads.
export const seedThreadPlacement = (target, placement = "side") =>
  target.addInitScript((placement) => {
    const key = "buzz-thread-placement.v1";
    if (!localStorage.getItem(key)) localStorage.setItem(key, placement);
  }, placement);
