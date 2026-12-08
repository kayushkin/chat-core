// One run for a burst of requests.
//
// The global session stream sends a `signal` frame for every signal that closes
// and a `session_brief` frame for every loose end that moves, and each frame used
// to make every surface re-read its whole list at once. Acknowledging the 369
// background notifications open on 2026-12-08 in one go would have asked for the
// 400 KB open-signals list 369 times, and dismissing nine loose ends would have
// asked nine times for every chat's briefs, 1.4 MB each. A request here schedules
// one run at the end of a short window, and every request inside that window joins
// it, so a burst costs a few re-reads while a single change still shows within the
// window. The window never slides, so a steady stream of frames cannot hold the run
// off for good.

export interface OneRunPerWindow {
  /** Ask for a run: one is scheduled for the end of the window unless one already
   *  is, and this request joins it. */
  request(): void;
  /** Drop the scheduled run, if any. */
  cancel(): void;
}

export function oneRunPerWindow(run: () => void, windowMilliseconds: number): OneRunPerWindow {
  let scheduled: ReturnType<typeof setTimeout> | null = null;
  return {
    request() {
      if (scheduled !== null) return;
      scheduled = setTimeout(() => {
        scheduled = null;
        run();
      }, windowMilliseconds);
    },
    cancel() {
      if (scheduled !== null) clearTimeout(scheduled);
      scheduled = null;
    },
  };
}
