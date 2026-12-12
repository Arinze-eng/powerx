/** Schedule foreground frames on RAF and hidden frames on a low-CPU timer.
 * Hidden progress is best effort, not real-time: the 100ms delay starts after
 * each frame, and the board's 50ms delta cap drops the rest. Browser throttling
 * or suspension can slow or pause it further. Missed time is not caught up.
 */
export function startBoardFrameScheduler(
  frame: (timestamp: number) => void | false,
  onError?: () => void,
): () => void {
  const visibilityDocument = typeof document === 'undefined' ? null : document;
  const hidden = () => visibilityDocument?.visibilityState === 'hidden';
  let active = true;
  let generation = 0;
  let pending:
    | { kind: 'raf'; id: number }
    | { kind: 'timer'; id: ReturnType<typeof setTimeout> }
    | null = null;

  const cancelPending = () => {
    generation++;
    if (pending?.kind === 'raf') cancelAnimationFrame(pending.id);
    else if (pending?.kind === 'timer') clearTimeout(pending.id);
    pending = null;
  };

  const stop = () => {
    if (!active) return;
    active = false;
    cancelPending();
    visibilityDocument?.removeEventListener?.('visibilitychange', onVisibilityChange);
  };

  const schedule = () => {
    if (!active) return;
    const ticket = ++generation;
    const run = (timestamp: number) => {
      // A canceled callback may already be queued. It must not restart a loop.
      if (!active || ticket !== generation) return;
      pending = null;
      try {
        if (frame(timestamp) === false) {
          stop();
        } else if (active && ticket === generation) {
          schedule();
        }
      } catch (error) {
        stop();
        onError?.();
        throw error;
      }
    };
    if (hidden()) {
      // The delay begins after the frame completes; no interval or busy wait.
      pending = { kind: 'timer', id: setTimeout(() => run(performance.now()), 100) };
    } else {
      pending = { kind: 'raf', id: requestAnimationFrame(run) };
    }
  };

  const onVisibilityChange = () => {
    if (!active) return;
    cancelPending();
    try {
      schedule();
    } catch (error) {
      stop();
      onError?.();
      throw error;
    }
  };
  visibilityDocument?.addEventListener?.('visibilitychange', onVisibilityChange);
  try {
    schedule();
  } catch (error) {
    stop();
    onError?.();
    throw error;
  }
  return stop;
}
