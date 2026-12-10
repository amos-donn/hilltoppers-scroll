import {
  clampIndex,
  stepTarget,
  offsetFor,
  indexFromOffset,
  settleTarget,
  innerCanScroll,
} from './snap.js';

const deck = document.getElementById('deck');
const track = document.getElementById('track');
const space = document.getElementById('space');
const status = document.getElementById('status');
const credit = document.getElementById('credit');
const creditWalking = document.getElementById('credit-walking');
const creditWalkingCount = document.getElementById('credit-walking-count');
const creditDone = document.getElementById('credit-done');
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

// How many posts to keep on each side of the one in view. A native flick can
// travel one post, so a small window is enough.
const WINDOW = 4;
const rendered = new Map();

// The settle: after the input ends, the feed glides to the post in the
// direction it was going. 300 ms, ease-out, the way a native feed settles.
const SETTLE_MS = 300;
const WHEEL_IDLE_MS = 140;
let animating = 0;
let gestureStart = 0;
let gestureStartTop = 0;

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

function cancelGlide() {
  if (animating) cancelAnimationFrame(animating);
  animating = 0;
  track.style.scrollSnapType = '';
}

// Glide from where the feed is now to the post it should rest on. Snap is off
// for the length of the glide, so the browser cannot pull it to another post
// halfway, and is put back at the end.
function glideTo(targetTop) {
  cancelGlide();
  const start = track.scrollTop;
  const distance = targetTop - start;
  if (Math.abs(distance) < 1) {
    track.scrollTop = targetTop;
    track.style.scrollSnapType = '';
    return;
  }
  if (reducedMotion) {
    track.scrollTop = targetTop;
    index = indexFromOffset(targetTop, height, posts.length);
    renderWindow();
    return;
  }
  track.style.scrollSnapType = 'none';
  const started = performance.now();
  const frame = (now) => {
    const t = Math.min(1, (now - started) / SETTLE_MS);
    const eased = 1 - Math.pow(1 - t, 3);
    track.scrollTop = start + distance * eased;
    if (t < 1) {
      animating = requestAnimationFrame(frame);
      return;
    }
    animating = 0;
    track.scrollTop = targetTop;
    track.style.scrollSnapType = '';
    index = indexFromOffset(targetTop, height, posts.length);
    renderWindow();
  };
  animating = requestAnimationFrame(frame);
}

function goTo(next, smooth = true) {
  if (!posts.length) return;
  index = clampIndex(next, posts.length);
  measure();
  renderWindow();
  const top = offsetFor(index, height);
  if (smooth) glideTo(top);
  else {
    cancelGlide();
    track.scrollTop = top;
  }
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

// A wheel or trackpad gesture follows the input 1:1, then settles on the post
// in the direction it was going. It never travels more than one post, and it
// never snaps while the input is still arriving.
const wheel = { active: false, start: 0, startTop: 0, direction: 0, delta: 0, timer: 0 };

track.addEventListener(
  'wheel',
  (event) => {
    if (event.ctrlKey) return;
    const direction = Math.sign(event.deltaY);
    if (!direction) return;
    if (innerScrollFor(event.target, direction)) return;
    event.preventDefault();
    if (!wheel.active) {
      wheel.active = true;
      wheel.start = indexFromOffset(track.scrollTop, height, posts.length);
      wheel.startTop = offsetFor(wheel.start, height);
      wheel.delta = 0;
      cancelGlide();
      track.style.scrollSnapType = 'none';
    }
    wheel.direction = direction;
    wheel.delta += Math.abs(event.deltaY);
    // One gesture may travel one screen at most, so a big wheel burst cannot
    // fly past several posts.
    const low = Math.max(0, wheel.startTop - height);
    const high = Math.min(posts.length * height - height, wheel.startTop + height);
    track.scrollTop = Math.min(high, Math.max(low, track.scrollTop + event.deltaY));
    clearTimeout(wheel.timer);
    wheel.timer = window.setTimeout(() => {
      wheel.active = false;
      const moved = wheel.delta;
      const travel = wheel.direction;
      const start = wheel.start;
      wheel.delta = 0;
      track.style.scrollSnapType = '';
      if (moved < 6) return;
      glideTo(offsetFor(clampIndex(start + travel, posts.length), height));
    }, WHEEL_IDLE_MS);
  },
  { passive: false },
);

// Touch and trackpad drags are the browser's own scroll: the feed follows the
// finger, and CSS scroll-snap settles it on release. We only remember where the
// gesture started, so a fast flick can never pass more than one post.
// True when the touch started inside a caption that has its own scroll. Those
// gestures belong to the caption, not the deck.
function inScroller(target) {
  let node = target instanceof Element ? target : null;
  while (node && node !== track) {
    const style = window.getComputedStyle(node);
    if (
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

let touchActive = false;
track.addEventListener(
  'touchstart',
  (event) => {
    if (event.touches.length > 1 || inScroller(event.target)) {
      touchActive = false;
      return;
    }
    touchActive = true;
    gestureStartTop = track.scrollTop;
    gestureStart = indexFromOffset(track.scrollTop, height, posts.length);
    // Snap is off for the gesture, so the browser cannot pull the feed to a
    // post while the finger is still down. The settle below owns the release.
    cancelGlide();
    track.style.scrollSnapType = 'none';
  },
  { passive: true },
);

// On release the feed glides to the post in the direction the finger was going,
// never more than one. A tap or a tiny wobble goes back to the post it started
// on, so the feed always rests exactly on a post.
function endTouch(event) {
  if (!touchActive) return;
  if (event.touches && event.touches.length) return;
  touchActive = false;
  const moved = track.scrollTop - gestureStartTop;
  const target =
    Math.abs(moved) < 24
      ? gestureStart
      : clampIndex(gestureStart + Math.sign(moved), posts.length);
  glideTo(offsetFor(target, height));
}
track.addEventListener('touchend', endTouch, { passive: true });
track.addEventListener('touchcancel', endTouch, { passive: true });

// Keep the window around the post in view while a native drag is moving.
let scrollFrame = 0;
track.addEventListener(
  'scroll',
  () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      if (animating || !posts.length) return;
      const at = indexFromOffset(track.scrollTop, height, posts.length);
      if (at !== index) {
        index = at;
        renderWindow();
      }
    });
  },
  { passive: true },
);

// After a native gesture ends, the browser snaps. If it landed between posts,
// or a fast flick passed more than one, glide to the right post.
function settle() {
  if (animating || !posts.length) return;
  const current = indexFromOffset(track.scrollTop, height, posts.length);
  const target = settleTarget(gestureStart, current, posts.length);
  if (target !== current) {
    glideTo(offsetFor(target, height));
    return;
  }
  const exact = offsetFor(current, height);
  if (Math.abs(track.scrollTop - exact) < 1) {
    index = current;
    renderWindow();
    return;
  }
  glideTo(exact);
}

if ('onscrollend' in window) {
  track.addEventListener('scrollend', settle);
} else {
  let settleTimer = 0;
  track.addEventListener('scroll', () => {
    clearTimeout(settleTimer);
    settleTimer = window.setTimeout(settle, 160);
  });
}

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
    goTo(0, false);
  } else if (key === 'End') {
    event.preventDefault();
    goTo(posts.length - 1, false);
  }
});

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
  const walking = feed.walking === true;

  creditWalking.hidden = !walking;
  creditDone.hidden = walking;
  creditWalkingCount.textContent = posts.length.toLocaleString('en-US');
  creditCount.textContent = posts.length.toLocaleString('en-US');
  if (total && total >= posts.length) {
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
  } else if (walking) {
    creditNote.hidden = true;
    creditNote.textContent = '';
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
  cancelGlide();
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
  gestureStart = 0;
  track.scrollTop = 0;
  renderWindow();
  credit.hidden = false;
  updateCredit(feed);
}

async function loadFeed() {
  // The Worker merges the deployed copy, the copy the daily job pushes to the
  // repo, and its own stored copy. The static file is the fallback.
  const urls = ['/api/posts.json', './data/posts.json'];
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
