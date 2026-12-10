// Hilltoppers Scroll — feed worker.
//
// One public page is read, at most once a day, and at most once every six hours
// when a visitor presses "Check for new posts". Everything else is served from
// R2 (fresh copies) or from the baked copy in /data/posts.json. No key, no
// token, no account, no other page on the school site.
//
// Routes
//   GET  /api/posts.json   the feed, stored copy first, baked copy second
//   POST /api/refresh      one controlled read of the school page
//   GET  /media/<id>.jpg   photos stored by this worker
//   *                      static files from /public

import { parseMashup, matchFacebook, readJpegSize } from './parser.js';

const SOURCE =
  'https://stjacademy.org/a-culture-of-caring-and-respect/sja-news/social-media-mashup/';
const USER_AGENT =
  'HilltoppersScroll/1.0 (one read a day; https://github.com/amos-donn/hilltoppers-scroll)';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const AUTO_GAP = DAY;
const MANUAL_GAP = 6 * HOUR;
// Same ceiling as the repo pipeline. New posts are added on top; nothing old is
// dropped for being old.
const MAX_POSTS = 2000;
const MAX_NEW_IMAGES = 4;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

const KEY_FEED = 'feed.json';
const KEY_STATE = 'state.json';
const mediaKey = (id) => `media/${id}.jpg`;

async function readJson(env, key) {
  const object = await env.FILES.get(key);
  if (!object) return null;
  try {
    return JSON.parse(await object.text());
  } catch {
    return null;
  }
}

async function writeJson(env, key, value) {
  await env.FILES.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
}

async function bakedFeed(env, origin) {
  try {
    const response = await env.ASSETS.fetch(new Request(new URL('/data/posts.json', origin)));
    if (!response.ok) return null;
    const feed = await response.json();
    return feed && Array.isArray(feed.posts) && feed.posts.length ? feed : null;
  } catch {
    return null;
  }
}

// The repo pipeline and this worker both keep a copy. Serve whichever was read
// most recently, so a fresh deploy is never hidden behind an older stored feed.
async function currentFeed(env, origin) {
  const [stored, baked] = await Promise.all([readJson(env, KEY_FEED), bakedFeed(env, origin)]);
  const usable = (feed) => feed && Array.isArray(feed.posts) && feed.posts.length > 0;
  if (usable(stored) && usable(baked)) {
    const storedAt = Date.parse(stored.readAt || 0) || 0;
    const bakedAt = Date.parse(baked.readAt || 0) || 0;
    return bakedAt > storedAt ? { feed: baked, from: 'baked' } : { feed: stored, from: 'stored' };
  }
  if (usable(stored)) return { feed: stored, from: 'stored' };
  if (usable(baked)) return { feed: baked, from: 'baked' };
  return { feed: null, from: 'none' };
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      ...headers,
    },
  });
}

// Store one photo we control. Instagram and Facebook photo links expire after a
// few days, so the bytes are copied now and never hotlinked later.
async function storeImage(env, post, facebook) {
  const match = matchFacebook(post, facebook);
  const url = match?.image || post.image;
  if (!url) return null;
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'image/jpeg,image/*' },
    });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_IMAGE_BYTES) return null;
    const size = readJpegSize(new Uint8Array(buffer.slice(0, 4096)));
    if (!size) return null;
    await env.FILES.put(mediaKey(post.id), buffer, {
      httpMetadata: { contentType: 'image/jpeg' },
    });
    return { image: `/media/${post.id}.jpg`, width: size.width, height: size.height };
  } catch {
    return null;
  }
}

function postRecord(post, image) {
  const record = {
    id: post.id,
    permalink: post.permalink,
    postedAt: post.postedAt,
    caption: post.caption,
    type: post.type,
    carousel: post.carousel || 0,
    image: image?.image || null,
    width: image?.width || null,
    height: image?.height || null,
    bytes: image?.bytes || null,
    srcset: image?.srcset || [],
  };
  return record;
}

async function mergeFeed(env, previous, parsed) {
  const known = new Map((previous?.posts || []).map((post) => [post.id, post]));
  const fresh = new Map(parsed.posts.map((post) => [post.id, post]));
  const ids = new Set([...known.keys(), ...fresh.keys()]);
  const records = new Map();
  let budget = MAX_NEW_IMAGES;

  for (const id of ids) {
    const post = fresh.get(id) || known.get(id);
    const old = known.get(id);
    if (old?.image) {
      records.set(id, postRecord(post, old));
      continue;
    }
    if (fresh.has(id) && budget > 0) {
      budget -= 1;
      const stored = await storeImage(env, post, parsed.facebook);
      if (stored) {
        records.set(id, postRecord(post, stored));
        continue;
      }
    }
    // A post whose photo could not be copied is still listed, without a photo
    // slot. An empty slot is honest; a broken image is not.
    records.set(id, postRecord(post, null));
  }

  const posts = [...records.values()]
    .sort((a, b) => b.postedAt - a.postedAt || String(b.id).localeCompare(String(a.id)))
    .slice(0, MAX_POSTS);

  return {
    source: SOURCE,
    account: parsed.account,
    accountPosts: parsed.accountPosts ?? previous?.accountPosts ?? null,
    count: posts.length,
    ceiling: MAX_POSTS,
    complete: previous?.complete ?? true,
    limited: posts.length >= MAX_POSTS ? true : previous?.limited ?? false,
    readAt: new Date().toISOString(),
    stale: false,
    staleReason: null,
    stopped: null,
    progress: null,
    posts,
  };
}

async function refresh(env, previous, { manual = false } = {}) {
  const state = (await readJson(env, KEY_STATE)) || {};
  const now = Date.now();
  const gap = manual ? MANUAL_GAP : AUTO_GAP;

  if (state.lastAttempt && now - state.lastAttempt < gap) {
    return { refreshed: false, reason: 'cooldown', ok: state.ok !== false, state };
  }

  // Mark the attempt before the fetch, so parallel requests cannot both read the
  // school site at the same moment.
  await writeJson(env, KEY_STATE, { ...state, lastAttempt: now });

  try {
    const response = await fetch(SOURCE, {
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.8',
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const html = await response.text();
    const parsed = parseMashup(html);
    if (!parsed.posts.length) throw new Error('no posts found in the page');

    const feed = await mergeFeed(env, previous, parsed);
    if (!feed.posts.length) throw new Error('nothing to store');

    await writeJson(env, KEY_FEED, feed);
    const nextState = {
      lastAttempt: now,
      lastSuccess: now,
      ok: true,
      error: null,
      count: feed.posts.length,
    };
    await writeJson(env, KEY_STATE, nextState);
    return { refreshed: true, ok: true, updated: feed.readAt !== previous?.readAt, feed, state: nextState };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const nextState = { ...state, lastAttempt: now, ok: false, error: message };
    await writeJson(env, KEY_STATE, nextState);
    return { refreshed: true, ok: false, error: message, state: nextState };
  }
}

function withFreshness(feed, state) {
  if (!feed) return null;
  const stale = state?.ok === false || feed.stale === true;
  return {
    ...feed,
    stale,
    staleReason: stale ? 'The school page could not be read.' : null,
    lastSuccess: state?.lastSuccess || null,
  };
}

async function handleRequest(request, env) {
  const url = new URL(request.url);

  if (url.pathname === '/api/posts.json') {
    const { feed, from } = await currentFeed(env, url.origin);
    if (!feed) return json({ posts: [], error: 'no feed copy' }, 503);
    const state = await readJson(env, KEY_STATE);
    return json(withFreshness(feed, state), 200, { 'x-feed-copy': from });
  }

  if (url.pathname === '/api/refresh') {
    if (request.method !== 'POST') {
      return json({ error: 'POST only' }, 405, { 'cache-control': 'no-store' });
    }
    const { feed } = await currentFeed(env, url.origin);
    const result = await refresh(env, feed, { manual: true });
    if (result.refreshed === false) {
      return json(
        { refreshed: false, reason: result.reason, ok: result.ok, feed: withFreshness(feed, result.state) },
        200,
        { 'cache-control': 'no-store' },
      );
    }
    if (!result.ok) {
      return json(
        { refreshed: true, ok: false, error: result.error, feed: withFreshness(feed, result.state) },
        200,
        { 'cache-control': 'no-store' },
      );
    }
    return json(
      {
        refreshed: true,
        ok: true,
        updated: result.updated,
        feed: withFreshness(result.feed, result.state),
      },
      200,
      { 'cache-control': 'no-store' },
    );
  }

  const media = url.pathname.match(/^\/media\/([A-Za-z0-9_-]+)\.jpg$/);
  if (media) {
    const object = await env.FILES.get(mediaKey(media[1]));
    if (!object) return new Response('Not found', { status: 404 });
    return new Response(object.body, {
      headers: {
        'content-type': object.httpMetadata?.contentType || 'image/jpeg',
        'cache-control': 'public, max-age=31536000, immutable',
      },
    });
  }

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    const response = await handleRequest(request, env);

    // A visitor to a stale copy quietly triggers one read, in the background, so
    // nobody waits on the school's server.
    if (response.ok && ctx?.waitUntil && new URL(request.url).pathname === '/api/posts.json') {
      const state = await readJson(env, KEY_STATE);
      const due = !state?.lastAttempt || Date.now() - state.lastAttempt >= AUTO_GAP;
      if (due) {
        const { feed } = await currentFeed(env, new URL(request.url).origin);
        ctx.waitUntil(refresh(env, feed, { manual: false }));
      }
    }
    return response;
  },

  async scheduled(event, env, ctx) {
    const origin = 'https://scroll.invalid';
    const { feed } = await currentFeed(env, origin);
    const task = refresh(env, feed, { manual: false });
    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task;
  },
};

export { refresh, mergeFeed, currentFeed };
