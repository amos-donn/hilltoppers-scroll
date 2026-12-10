import {
  clampIndex,
  stepTarget,
  offsetFor,
  indexFromOffset,
  acceptsStep,
  innerCanScroll,
} from './snap.js';

const deck = document.getElementById('deck');
const track = document.getElementById('track');
const space = document.getElementById('space');
const status = document.getElementById('status');
const credit = document.getElementById('credit');
const creditCount = document.getElementById('credit-count');
const creditTotal = document.getElementById('credit-total');
const creditTotalWrap = document.getElementById('credit-total-wrap');
const creditRead = document.getElementById('credit-read');
const creditNote = document.getElementById('credit-note');
const creditLimit = document.getElementById('credit-limit');
const refreshButton = document.getElementById('refresh');

const dateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  day: 'numeric',
  year: 'numeric',
});
const readFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// Every post in the data file, newest first. Only the ones near the screen are
// in the page at any moment: a few thousand posts would be slow to build and
// heavy to hold.
let posts = [];
let height = 0;
let index = 0;
let feedState = null;

// How many posts to keep on each side of the one in view. A flick lands on the
// next post before the one after it is built, so a small window is enough.
const WINDOW = 3;
const rendered = new Map();

// One gesture, one post. `locked` holds a gesture that is still arriving (wheel
// momentum, repeated swipes) so it cannot carry into a second post.
const gesture = { locked: false, lastStepAt: 0 };
let releaseTimer = 0;

function measure() {
  // One post is exactly one screen of the scroller, not the whole deck: the
  // credit strip below the track takes its own height, and a post must never
  // slide under it. Fractional heights on purpose: a screen is often 582.75 px
  // tall, and rounding each offset would drift by a pixel per post.
  height = track.clientHeight || window.innerHeight;
  deck.style.setProperty('--deck-h', `${height}px`);
}

function setSpace() {
  space.style.height = `${posts.length * height}px`;
}

function goTo(next, smooth = true) {
  if (!posts.length) return;
  index = clampIndex(next, posts.length);
  measure();
  renderWindow();
  track.scrollTo({
    top: offsetFor(index, height),
    behavior: smooth && !reducedMotion ? 'smooth' : 'auto',
  });
}

function step(direction, smooth = true) {
  const next = stepTarget(index, direction, posts.length);
  if (next === index) return false;
  goTo(next, smooth);
  return true;
}

// True when the event happened inside a scroller (an expanded caption) that can
// still move in this direction. Those gestures stay with the caption.
function innerScrollFor(target, direction) {
  let node = target instanceof Element ? target : null;
  while (node && node !== track) {
    const style = window.getComputedStyle(node);
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
      const canScroll = innerCanScroll(
        {
          scrollTop: node.scrollTop,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
        },
        direction,
      );
      if (canScroll) return true;
    }
    node = node.parentElement;
  }
  return false;
}

function beginGesture(direction) {
  clearTimeout(releaseTimer);
  gesture.locked = true;
  gesture.lastStepAt = performance.now();
  step(direction);
}

function endGestureSoon() {
  clearTimeout(releaseTimer);
  releaseTimer = window.setTimeout(() => {
    gesture.locked = false;
  }, 260);
}

track.addEventListener(
  'wheel',
  (event) => {
    if (event.ctrlKey) return;
    const direction = Math.sign(event.deltaY);
    if (!direction) return;
    if (innerScrollFor(event.target, direction)) return;
    event.preventDefault();
    const now = performance.now();
    if (!acceptsStep(gesture, now)) {
      endGestureSoon();
      return;
    }
    beginGesture(direction);
    endGestureSoon();
  },
  { passive: false },
);

let touchStart = null;

track.addEventListener(
  'touchstart',
  (event) => {
    if (event.touches.length !== 1) {
      touchStart = null;
      return;
    }
    const touch = event.touches[0];
    touchStart = { y: touch.clientY, x: touch.clientX, release: false };
  },
  { passive: true },
);

track.addEventListener(
  'touchmove',
  (event) => {
    if (!touchStart || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dy = touchStart.y - touch.clientY;
    const direction = Math.sign(dy) || 1;
    if (innerScrollFor(event.target, direction)) {
      touchStart.release = true;
      return;
    }
    if (event.cancelable) event.preventDefault();
  },
  { passive: false },
);

track.addEventListener(
  'touchend',
  (event) => {
    const start = touchStart;
    touchStart = null;
    if (!start || start.release) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dy = start.y - touch.clientY;
    const dx = start.x - touch.clientX;
    if (Math.abs(dy) < 16 || Math.abs(dy) <= Math.abs(dx)) return;
    // One flick, one post. Speed and momentum are deliberately ignored.
    if (step(Math.sign(dy)) && !reducedMotion) endGestureSoon();
  },
  { passive: true },
);

document.addEventListener('keydown', (event) => {
  // A focused link or button keeps its own keys.
  if (event.target instanceof Element && event.target.closest('a, button, input, textarea, select')) {
    return;
  }
  const { key, shiftKey } = event;
  if (key === 'ArrowDown' || key === 'PageDown' || (key === ' ' && !shiftKey)) {
    event.preventDefault();
    step(1);
  } else if (key === 'ArrowUp' || key === 'PageUp' || (key === ' ' && shiftKey)) {
    event.preventDefault();
    step(-1);
  } else if (key === 'Home') {
    event.preventDefault();
    // Jump straight there: a smooth scroll across many posts is stopped early by
    // scroll-snap-stop, and would land between two posts.
    goTo(0, false);
  } else if (key === 'End') {
    event.preventDefault();
    goTo(posts.length - 1, false);
  }
});

// The browser can still settle the scroll itself (a resize, a snap correction).
// Resync the index so the next gesture starts from the post in view.
function syncIndex() {
  if (!height) return;
  index = indexFromOffset(track.scrollTop, height, posts.length);
  renderWindow();
}

if ('onscrollend' in window) {
  track.addEventListener('scrollend', syncIndex);
} else {
  let syncTimer = 0;
  track.addEventListener('scroll', () => {
    clearTimeout(syncTimer);
    syncTimer = window.setTimeout(syncIndex, 140);
  });
}

let fitTimer = 0;
const resizeObserver = new ResizeObserver(() => {
  const before = height;
  measure();
  if (before !== height && posts.length) {
    setSpace();
    placeRendered();
    goTo(index, false);
    clearTimeout(fitTimer);
    fitTimer = window.setTimeout(fitCaptions, 150);
  }
});
resizeObserver.observe(deck);
// The credit strip appears after the first render and takes height from the
// track, so the caption fit has to run again when the track changes size.
resizeObserver.observe(track);

function buildPost(post, position) {
  const article = document.createElement('article');
  article.className = 'post';
  article.dataset.id = post.id;
  article.setAttribute('aria-roledescription', 'post');
  article.setAttribute('aria-label', `Post ${position + 1} of ${posts.length}`);

  // The data file carries the saved photo as a path plus its real size, and the
  // smaller widths the pipeline made for phones.
  const photo =
    typeof post.image === 'string'
      ? { src: post.image, width: post.width, height: post.height, srcset: post.srcset || [] }
      : post.image;

  if (photo?.src) {
    const media = document.createElement('div');
    media.className = 'post__media';
    const img = document.createElement('img');
    img.src = photo.src;
    img.alt = post.caption
      ? post.caption.replace(/\s+/g, ' ').slice(0, 160)
      : 'Photo from @stjacademy on Instagram';
    if (photo.srcset?.length > 1) {
      img.srcset = photo.srcset.map((variant) => `${variant.src} ${variant.width}w`).join(', ');
      img.sizes = '(max-width: 640px) 100vw, 640px';
    }
    if (photo.width && photo.height) {
      img.width = photo.width;
      img.height = photo.height;
    }
    img.loading = 'lazy';
    img.decoding = 'async';
    media.appendChild(img);
    article.appendChild(media);
  }

  const band = document.createElement('div');
  band.className = 'post__band';

  if (post.caption) {
    const caption = document.createElement('p');
    caption.className = 'post__caption';
    caption.textContent = post.caption;
    band.appendChild(caption);

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'post__more';
    more.textContent = 'Read the full caption';
    more.hidden = true;
    more.addEventListener('click', () => {
      const open = band.dataset.open === 'true';
      band.dataset.open = open ? 'false' : 'true';
      more.textContent = open ? 'Read the full caption' : 'Show less';
      if (!open) {
        band.scrollIntoView({ block: 'nearest' });
      } else {
        band.scrollTop = 0;
      }
    });
    band.appendChild(more);
    article.dataset.hasMore = 'false';
  }

  const meta = document.createElement('div');
  meta.className = 'post__meta';

  const account = document.createElement('span');
  account.className = 'post__account';
  account.textContent = '@stjacademy';
  meta.appendChild(account);

  if (post.postedAt) {
    const date = document.createElement('time');
    date.className = 'post__date';
    const iso = new Date(post.postedAt).toISOString();
    date.dateTime = iso;
    date.textContent = dateFormat.format(new Date(post.postedAt));
    meta.appendChild(date);
  }

  const link = document.createElement('a');
  link.className = 'post__link';
  link.href = post.permalink;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'View on Instagram';
  meta.appendChild(link);

  band.appendChild(meta);
  article.appendChild(band);
  return article;
}

function placeRendered() {
  for (const [position, article] of rendered) {
    article.style.top = `${offsetFor(position, height)}px`;
  }
}

// Put the posts around `index` in the page and take the far ones out. Photos
// that scroll back into view are the same files, so the browser serves them
// from its cache and no photo is fetched again.
function renderWindow(force = false) {
  if (!posts.length) return;
  const start = Math.max(0, index - WINDOW);
  const end = Math.min(posts.length - 1, index + WINDOW);

  for (const [position, article] of rendered) {
    if (position < start || position > end) {
      article.remove();
      rendered.delete(position);
    }
  }

  const added = [];
  for (let position = start; position <= end; position += 1) {
    if (rendered.has(position) && !force) continue;
    const old = rendered.get(position);
    if (old) {
      old.remove();
      rendered.delete(position);
    }
    const article = buildPost(posts[position], position);
    article.style.top = `${offsetFor(position, height)}px`;
    track.appendChild(article);
    rendered.set(position, article);
    added.push(article);
  }
  if (added.length) fitCaptions();
}

function clearWindow() {
  for (const article of rendered.values()) article.remove();
  rendered.clear();
}

// A wide photo on a tall screen leaves real paper below it. Rather than leave it
// empty, the caption takes as many lines as the screen has room for, and the
// "Read the full caption" control appears only when the text is still cut.
//
// The line count is worked out from the photo's own shape and the band's budget,
// not from a measure-and-grow loop, so it lands the same way on every load.
function fitCaptions() {
  for (const article of rendered.values()) {
    const caption = article.querySelector('.post__caption');
    const more = article.querySelector('.post__more');
    const band = article.querySelector('.post__band');
    const meta = article.querySelector('.post__meta');
    const img = article.querySelector('img');
    if (!caption || !more || !band || !meta) continue;

    const bandStyle = window.getComputedStyle(band);
    const lineHeight = parseFloat(window.getComputedStyle(caption).lineHeight) || 21;
    const padding = (parseFloat(bandStyle.paddingTop) || 0) + (parseFloat(bandStyle.paddingBottom) || 0);
    const gap = parseFloat(bandStyle.rowGap) || 0;
    const control = 20;
    const postHeight = article.clientHeight;
    const photoHeight = img && img.width ? Math.round((img.clientWidth * img.height) / img.width) : 0;
    const bandMax = Math.min(postHeight - photoHeight, postHeight * 0.46);
    // 4 px of slack: sub-pixel line heights must never push the date and link
    // past the band's maximum height.
    const budget = bandMax - padding - meta.offsetHeight - gap * 2 - control - 4;
    const lines = Math.max(3, Math.floor(budget / lineHeight));

    caption.style.webkitLineClamp = String(lines);
    const truncated = caption.scrollHeight > caption.clientHeight + 1;
    more.hidden = !truncated;
    article.dataset.hasMore = String(truncated);
  }
}

function updateCredit(feed) {
  const total = Number(feed.accountPosts) || 0;
  creditCount.textContent = posts.length.toLocaleString('en-US');
  if (total && total > posts.length) {
    creditTotalWrap.hidden = false;
    creditTotal.textContent = total.toLocaleString('en-US');
  } else if (total && total === posts.length) {
    creditTotalWrap.hidden = false;
    creditTotal.textContent = total.toLocaleString('en-US');
  } else {
    creditTotalWrap.hidden = true;
  }

  if (feed.readAt) {
    creditRead.dateTime = feed.readAt;
    creditRead.textContent = readFormat.format(new Date(feed.readAt));
  } else {
    creditRead.textContent = 'unknown';
  }

  creditLimit.hidden = !feed.limited;
  creditLimit.textContent = feed.limited
    ? `Showing the newest ${Number(feed.ceiling || posts.length).toLocaleString('en-US')} posts.`
    : '';

  const readAt = feed.readAt ? new Date(feed.readAt).getTime() : 0;
  const old = readAt && Date.now() - readAt > 36 * 60 * 60 * 1000;
  if (feed.stale || old) {
    creditNote.hidden = false;
    creditNote.textContent = feed.stale
      ? `The school page could not be read. This is the copy from ${creditRead.textContent}.`
      : `This copy is from ${creditRead.textContent}.`;
  } else if (feed.complete === false) {
    creditNote.hidden = false;
    creditNote.textContent = 'Reading older posts is not finished yet. The next check carries on from here.';
  } else if (!feed.limited && total > posts.length) {
    // The school's own page stops before the account's oldest posts. Say so,
    // instead of suggesting the rest do not exist.
    creditNote.hidden = false;
    creditNote.textContent = 'The school page lists no older posts.';
  } else {
    creditNote.hidden = true;
    creditNote.textContent = '';
  }
}

function render(feed) {
  feedState = feed;
  posts = Array.isArray(feed.posts) ? feed.posts : [];
  clearWindow();

  if (!posts.length) {
    status.hidden = false;
    status.textContent = 'No posts to show right now.';
    space.style.height = '0px';
    credit.hidden = true;
    return;
  }
  status.hidden = true;

  measure();
  setSpace();
  index = 0;
  track.scrollTop = 0;
  renderWindow();
  credit.hidden = false;
  updateCredit(feed);
}

async function loadFeed() {
  // The data file is a static asset: one load, cached at the edge, compressed.
  const urls = ['./data/posts.json', '/api/posts.json'];
  for (const url of urls) {
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' } });
      if (!response.ok) continue;
      const feed = await response.json();
      if (feed && Array.isArray(feed.posts) && feed.posts.length) {
        render(feed);
        return;
      }
    } catch {
      // Try the next copy.
    }
  }
  status.hidden = false;
  status.textContent = 'The posts could not be loaded.';
  credit.hidden = true;
}

let refreshBusy = false;
refreshButton.addEventListener('click', async () => {
  if (refreshBusy) return;
  refreshBusy = true;
  refreshButton.disabled = true;
  const label = refreshButton.textContent;
  refreshButton.textContent = 'Checking';
  try {
    const response = await fetch('/api/refresh', {
      method: 'POST',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    if (result.refreshed === false && result.reason === 'cooldown') {
      creditNote.hidden = false;
      creditNote.textContent = 'This page checks the school site a few times a day. Try again later.';
    } else if (result.ok && result.feed?.posts?.length) {
      render(result.feed);
      creditNote.hidden = false;
      creditNote.textContent = result.updated
        ? 'New posts added.'
        : 'No new posts since the last check.';
    } else {
      creditNote.hidden = false;
      creditNote.textContent = 'The school page could not be read. The posts above are still the last good copy.';
    }
  } catch {
    creditNote.hidden = false;
    creditNote.textContent = 'The refresh service is not reachable from this copy of the page.';
  } finally {
    refreshButton.textContent = label;
    refreshButton.disabled = false;
    refreshBusy = false;
  }
});

// Photos change the space the caption has, so fit again once they are in.
window.addEventListener('load', () => fitCaptions());

loadFeed();
