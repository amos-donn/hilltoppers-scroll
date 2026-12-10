import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import worker from '../src/worker.js';

const root = path.resolve(import.meta.dirname, '..');
const baked = await readFile(path.join(root, 'public/data/posts.json'), 'utf8');
const bakedCount = JSON.parse(baked).posts.length;

// The saved school page is optional. Without it, a page in the plugin's shape is
// built here so the worker tests still run in a fresh clone.
let page = '';
try {
  page = await readFile(path.join(root, 'research/mashup.html'), 'utf8');
} catch {
  page = '';
}
if (!page) {
  // Build the page from the baked copy, so the same posts are known here.
  const saved = JSON.parse(baked).posts;
  const posts = saved.map((post) => {
    const date = Math.floor(post.postedAt / 1000);
    return `<div class="sbi_item sbi_type_image sbi_new" role="listitem" id="sbi_${post.id}" data-date="${date}" data-likes="1" data-comments="0">
      <a class="sbi_photo" href="${post.permalink}" data-img-src-set="{&quot;d&quot;:&quot;https://images.test/${post.id}.jpg&quot;}" data-url="${post.permalink}"><img></a>
      <span class="sbi_caption">${post.caption}</span>
    </div>`;
  });
  page = `<div id="sb_instagram" data-locatornonce="test"><span class="sbi_posts_count" aria-label="${saved.length} posts">${saved.length}</span><div id="sbi_images" role="list">${posts.join('')}</div><div id="sbi_load"></div></div>`;
}

// A tiny JPEG header the worker can measure (720 x 720).
const jpeg = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x02, 0xd0, 0x00, 0x00,
]);

function makeEnv({ withStoredFeed = false, bakedFeed = baked } = {}) {
  const store = new Map();
  if (withStoredFeed) store.set('feed.json', baked);
  return {
    store,
    FILES: {
      async get(key) {
        if (!store.has(key)) return null;
        const value = store.get(key);
        if (typeof value === 'string') {
          return { text: async () => value, body: value, httpMetadata: {} };
        }
        return {
          text: async () => Buffer.from(value).toString('bits'),
          body: new Blob([value]).stream(),
          httpMetadata: { contentType: 'image/jpeg' },
        };
      },
      async put(key, value) {
        store.set(key, value);
      },
      async head(key) {
        return store.has(key) ? { key } : null;
      },
    },
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url ?? String(request));
        if (url.pathname === '/data/posts.json') {
          return new Response(bakedFeed, { headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname === '/') {
          return new Response('<html>index</html>', { headers: { 'content-type': 'text/html' } });
        }
        return new Response('not found', { status: 404 });
      },
    },
  };
}

function ctx() {
  const tasks = [];
  return { tasks, waitUntil: (task) => tasks.push(task) };
}

function get(env, url = 'https://scroll.test/api/posts.json') {
  return worker.fetch(new Request(url), env, ctx());
}

test('a first visit is served the baked copy, with no school request', async () => {
  const env = makeEnv();
  let schoolReads = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    schoolReads += 1;
    throw new Error('offline in this test');
  };
  try {
    const response = await get(env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-feed-copy'), 'baked');
    const feed = await response.json();
    assert.equal(feed.posts.length, bakedCount);
    assert.equal(feed.posts[0].permalink, 'https://www.instagram.com/p/Dgu3BqOl6nv/');
    assert.match(feed.posts[0].image, /^\/img\//);
    assert.equal(feed.stale, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a failed school read keeps the last good copy and says so quietly', async () => {
  const env = makeEnv();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('blocked', { status: 403 });
  try {
    const response = await worker.fetch(
      new Request('https://scroll.test/api/refresh', { method: 'POST' }),
      env,
      ctx(),
    );
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.refreshed, true);
    assert.equal(result.ok, false);
    assert.match(result.error, /403/);
    assert.equal(result.feed.posts.length, bakedCount, 'the copy must survive a failed read');
    assert.equal(result.feed.stale, true, 'the copy is served, and marked as a copy');
    assert.match(result.feed.staleReason, /could not be read/);

    const after = await (await get(env)).json();
    assert.equal(after.posts.length, bakedCount);
    assert.equal(after.stale, true);
    assert.match(after.staleReason, /could not be read/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a successful read parses the page, stores photos and serves them from R2', async () => {
  // The baked copy already covers 8 posts, so the 4 newest-looking leftovers
  // are the ones whose photos have to be copied in this run.
  const trimmed = JSON.parse(baked);
  trimmed.posts = trimmed.posts.slice(0, 8);
  const env = makeEnv({ bakedFeed: JSON.stringify(trimmed) });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://stjacademy.org/')) {
      return new Response(page, { headers: { 'content-type': 'text/html' } });
    }
    if (url.startsWith('https://')) {
      return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const response = await worker.fetch(
      new Request('https://scroll.test/api/refresh', { method: 'POST' }),
      env,
      ctx(),
    );
    const result = await response.json();
    assert.equal(result.ok, true);
    assert.equal(result.feed.posts.length, 12);

    const stored = result.feed.posts.filter((post) => String(post.image).startsWith('/media/'));
    assert.equal(stored.length, 4, 'new photos are copied in a small batch');
    assert.equal(stored[0].width, 720);
    assert.equal(stored[0].height, 720);
    assert.ok(env.store.has(`media/${stored[0].id}.jpg`));

    const served = await worker.fetch(
      new Request(`https://scroll.test${stored[0].image}`),
      env,
      ctx(),
    );
    assert.equal(served.status, 200);
    assert.equal(served.headers.get('content-type'), 'image/jpeg');
    assert.equal(served.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    const next = await (await get(env)).json();
    assert.equal(next.stale, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a second manual refresh inside the window does not read the school again', async () => {
  const env = makeEnv();
  let schoolReads = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://stjacademy.org/')) {
      schoolReads += 1;
      return new Response(page, { headers: { 'content-type': 'text/html' } });
    }
    return new Response(jpeg, { headers: { 'content-type': 'image/jpeg' } });
  };
  try {
    const first = await worker.fetch(
      new Request('https://scroll.test/api/refresh', { method: 'POST' }),
      env,
      ctx(),
    );
    assert.equal((await first.json()).refreshed, true);
    const second = await worker.fetch(
      new Request('https://scroll.test/api/refresh', { method: 'POST' }),
      env,
      ctx(),
    );
    const result = await second.json();
    assert.equal(result.refreshed, false);
    assert.equal(result.reason, 'cooldown');
    assert.equal(schoolReads, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a page with no posts is treated as a failed read, not an empty feed', async () => {
  const env = makeEnv({ withStoredFeed: true });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('<html><body>maintenance</body></html>');
  try {
    const response = await worker.fetch(
      new Request('https://scroll.test/api/refresh', { method: 'POST' }),
      env,
      ctx(),
    );
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.match(result.error, /no posts/);
    assert.equal(result.feed.posts.length, bakedCount);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('the page itself is served by the static assets', async () => {
  const env = makeEnv();
  const response = await get(env, 'https://scroll.test/');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /index/);
});
