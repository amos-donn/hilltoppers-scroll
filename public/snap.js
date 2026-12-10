// Snap maths for the one-post-per-screen deck.
// Pure functions only, so the deck, the tests and any future caller agree on
// what "one flick, one post" means.

export function clampIndex(index, count) {
  if (!count || count < 1) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(count - 1, Math.max(0, Math.trunc(index)));
}

// A step is never more than one post, and never leaves the deck.
export function stepTarget(index, delta, count) {
  if (!count) return 0;
  const direction = Math.sign(delta);
  if (direction === 0) return clampIndex(index, count);
  return clampIndex(clampIndex(index, count) + direction, count);
}

// After a gesture, the post to rest on: the one in the direction of travel,
// never more than one post from where the gesture started. A hard flick and a
// soft flick land the same place.
export function settleTarget(startIndex, currentIndex, count) {
  const start = clampIndex(startIndex, count);
  const current = clampIndex(currentIndex, count);
  const moved = current - start;
  if (Math.abs(moved) <= 1) return current;
  return clampIndex(start + Math.sign(moved), count);
}

export function offsetFor(index, height) {
  const h = Number(height);
  if (!Number.isFinite(h) || h <= 0) return 0;
  return Math.round(clampIndex(index, Number.MAX_SAFE_INTEGER) * h);
}

export function indexFromOffset(offset, height, count) {
  const h = Number(height);
  if (!Number.isFinite(h) || h <= 0) return 0;
  return clampIndex(Math.round(Number(offset || 0) / h), count);
}

// A scroller inside a post (an expanded caption) keeps its own wheel and touch
// gestures while it still has room to move in that direction.
export function innerCanScroll({ scrollTop, scrollHeight, clientHeight }, direction) {
  const room = scrollHeight - clientHeight;
  if (!(room > 1)) return false;
  if (direction > 0) return scrollTop + clientHeight < scrollHeight - 1;
  if (direction < 0) return scrollTop > 0;
  return false;
}
