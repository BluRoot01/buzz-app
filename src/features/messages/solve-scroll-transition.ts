export type ThreadScrollMode =
  | "positioning"
  | "following"
  | "reading"
  | "jumping";

type Geometry = {
  mode: ThreadScrollMode;
  physicalReadback: number;
  legalMax: number;
  extentChange: number;
  scrollShift: number;
  origin: number;
  total: number;
  activeInput: boolean;
  deferCorrection: boolean;
  upward: number;
  // Absolute scroll offset that puts the measured landmark at its desired top.
  desiredLandmark: number;
  unread?:
    | {
        top: number;
        cover: number;
        measuredToEnd: boolean;
        tailGrew: boolean;
        viewport: number;
      }
    | undefined;
};

export function nearShiftEdge(
  shift: number,
  top: number,
  origin: number,
  total: number,
) {
  return (
    shift !== 0 && (top - origin <= Math.max(0, -shift) + 96 || total <= shift)
  );
}

/** All geometry is in the currently translated list's coordinate system.
 * A deferred correction moves the list under a stationary native scroll offset. */
export function solveScrollTransition(g: Geometry) {
  const top = Math.max(0, Math.min(g.physicalReadback, g.legalMax));
  let mode = g.mode;
  const line = g.unread;
  if (
    line &&
    mode === "following" &&
    line.tailGrew &&
    line.top >= 0 &&
    line.top < line.viewport &&
    line.top - (g.legalMax - top) < line.cover
  )
    mode = "reading";
  else if (
    line &&
    mode === "reading" &&
    line.measuredToEnd &&
    top + line.top - line.cover >= g.legalMax - 0.5
  )
    mode = "following";

  let shift = g.scrollShift;
  let target = mode === "reading" ? g.desiredLandmark : top;
  // At a native clamp, translating farther would shrink the physical range
  // under the reader. Rebase that landmark at the actual edge instead.
  if (
    mode === "reading" &&
    g.activeInput &&
    g.deferCorrection &&
    target >= 0 &&
    target <= g.legalMax + g.extentChange + 0.5
  ) {
    shift += target - g.physicalReadback;
    target = top;
  }
  if (
    !g.activeInput ||
    mode !== "reading" ||
    nearShiftEdge(shift, top, g.origin, g.total)
  ) {
    target += shift;
    shift = 0;
  }
  // The physical maximum grows by the amount of translation released.
  if (mode === "following" && !g.upward) target = g.legalMax + g.scrollShift;
  return { target, shift, mode };
}
