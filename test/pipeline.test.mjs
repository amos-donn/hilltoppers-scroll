import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { sync, collect, WIDTHS, MAX_POSTS } from '../scripts/sync.mjs';

// A page in the school's own shape, built here so the test needs no saved copy.
// Three posts: two with captions, one with none.
function postHtml({ id, date, permalink, image, caption }) {
  return `<div class="sbi_item sbi_type_image sbi_new sbi_transition" role="listitem" id="sbi_${id}" data-date="${date}" data-numcomments="0" data-template="ft_masonry_cards">
  <div class="sbi_inner_wrap">
    <a class="sbi_photo" target="_blank" rel="nofollow noopener" href="${permalink}" data-full-res="${image}" data-img-src-set="{&quot;d&quot;:&quot;${image}&quot;,&quot;640&quot;:&quot;${image}&quot;}" data-url="${permalink}"><img src="placeholder.png"></a>
    <span class="sbi_caption">${caption}</span>
  </div>
</div>`;
}

function buildPage(posts) {
  return `<html><body><div id="sb_instagram" data-locatornonce="test-nonce" data-postid="9359" data-feedid="*1" data-shortcode-atts="{&quot;feed&quot;:&quot;1&quot;}"><span class="sbi_posts_count" aria-label="3316 posts">3,316</span><div id="sbi_images" role="list">${posts.map(postHtml).join('')}</div><div id="sbi_load"></div></div></body></html>`;
}

const POSTS = [
  { id: '111', date: '1796828713', permalink: 'https://www.instagram.com/p/AAA/', image: 'https://images.test/a.jpg', caption: 'The newest saved post.' },
  { id: '222', date: '1796740401', permalink: 'https://www.instagram.com/p/BBB/', image: 'https://images.test/b.jpg', caption: 'An older post with words.' },
  { id: '333', date: '1796653691', permalink: 'https://www.instagram.com/p/CCC/', image: 'https://images.test/c.jpg', caption: '' },
];
const NEW_POST = {
  id: '444',
  date: '1796900000',
  permalink: 'https://www.instagram.com/p/DDD/',
  image: 'https://images.test/d.jpg',
  caption: 'A post the pipeline has never seen.',
};

const page = buildPage(POSTS);
const pageWithNewPost = buildPage([NEW_POST, ...POSTS]);

// One real JPEG for every download, so sharp has something honest to resize.
const sourcePhoto = await sharp({
  create: { width: 1400, height: 900, channels: 3, background: { r: 90, g: 120, b: 90 } },
})
  .jpeg()
  .toBuffer();

function fakeFetchImage() {
  const calls = [];
  const fetchImage = async (url) => {
    calls.push(url);
    return sourcePhoto;
  };
  fetchImage.calls = calls;
  return fetchImage;
}

async function snapshot(dir) {
  const files = {};
  for (const name of await readdir(dir)) {
    const full = path.join(dir, name);
    const info = await stat(full);
    const bytes = await readFile(full);
    files[name] = {
      size: info.size,
      mtime: info.mtimeMs,
      hash: createHash('sha256').update(bytes).digest('hex'),
    };
  }
  return files;
}

test('a run from empty saves every post, then a second run touches nothing', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();

  const first = await sync({ html: page, outDir, fetchImage });
  assert.equal(first.data.posts.length, 3);
  assert.equal(first.stats.added, 3);
  assert.equal(first.stats.downloaded, 3);
  assert.equal(first.stats.resized, 3 * WIDTHS.length);
  assert.equal(fetchImage.calls.length, 3);

  const data = JSON.parse(await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8'));
  assert.equal(data.count, 3);
  assert.equal(data.posts[0].permalink, 'https://www.instagram.com/p/AAA/', 'newest first');
  for (const post of data.posts) {
    assert.match(post.image, /^\/img\/\d+-\d+\.jpg$/);
    assert.ok(post.width > 0 && post.height > 0 && post.bytes > 0);
    assert.equal(post.srcset.length, WIDTHS.length);
    // Real aspect ratio kept: the test photo is 1400 x 900.
    assert.ok(Math.abs(post.width / post.height - 1400 / 900) < 0.01);
    assert.ok(post.width <= 1400, 'never upscaled');
  }
  const empty = data.posts.find((post) => post.id === '333');
  assert.equal(empty.caption, '', 'the post with no caption is still listed');

  const before = await snapshot(path.join(outDir, 'public/img'));

  const second = await sync({ html: page, outDir, fetchImage });
  assert.equal(second.stats.downloaded, 0, 'no photo is downloaded twice');
  assert.equal(second.stats.resized, 0, 'no photo is resized twice');
  assert.equal(second.stats.kept, 3);
  assert.equal(fetchImage.calls.length, 3, 'the second run made no photo request');

  const after = await snapshot(path.join(outDir, 'public/img'));
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
  for (const name of Object.keys(before)) {
    assert.equal(after[name].hash, before[name].hash, `${name} was rewritten`);
    assert.equal(after[name].mtime, before[name].mtime, `${name} was touched`);
  }
});

test('a new post downloads and resizes only itself', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  await sync({ html: page, outDir, fetchImage });
  const before = await snapshot(path.join(outDir, 'public/img'));
  const callsBefore = fetchImage.calls.length;

  const changed = await sync({ html: pageWithNewPost, outDir, fetchImage });

  assert.equal(changed.stats.downloaded, 1, 'only the new post is downloaded');
  assert.equal(changed.stats.added, 1);
  assert.equal(changed.stats.kept, 3);
  assert.equal(changed.stats.resized, WIDTHS.length, 'only the new post is resized');
  assert.equal(fetchImage.calls.length, callsBefore + 1);
  assert.match(fetchImage.calls.at(-1), /images\.test\/d\.jpg/);

  const after = await snapshot(path.join(outDir, 'public/img'));
  for (const name of Object.keys(before)) {
    assert.ok(after[name], `${name} must still be there`);
    assert.equal(after[name].hash, before[name].hash, `${name} was rewritten`);
    assert.equal(after[name].mtime, before[name].mtime, `${name} was touched`);
  }
  const added = Object.keys(after).filter((name) => !before[name]);
  assert.equal(added.length, WIDTHS.length, 'only the new post added files');

  const data = JSON.parse(await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8'));
  assert.equal(data.count, 4);
  assert.equal(data.posts[0].id, '444', 'newest first');
  assert.equal(data.posts[0].caption, 'A post the pipeline has never seen.');
  assert.equal(data.posts[0].permalink, 'https://www.instagram.com/p/DDD/');
});

test('a changed caption keeps the photo and updates the words', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  await sync({ html: page, outDir, fetchImage });
  const before = await snapshot(path.join(outDir, 'public/img'));

  const edited = POSTS.map((post) =>
    post.id === '111' ? { ...post, caption: 'The school changed the words on this post.' } : post,
  );
  const run = await sync({ html: buildPage(edited), outDir, fetchImage });

  assert.equal(run.stats.downloaded, 0, 'an edited caption never downloads the photo again');
  assert.equal(run.stats.kept, 3);
  const data = JSON.parse(await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8'));
  assert.equal(data.posts[0].caption, 'The school changed the words on this post.');
  assert.deepEqual(await snapshot(path.join(outDir, 'public/img')), before);
});

test('a post whose photo fails is skipped, and the rest of the page is saved', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  await sync({ html: page, outDir, fetchImage });
  const filesBefore = await snapshot(path.join(outDir, 'public/img'));

  const broken = async (url) => {
    if (url.includes('d.jpg')) throw new Error('photo answered HTTP 403');
    return sourcePhoto;
  };
  const run = await sync({ html: buildPage([NEW_POST, POSTS[1], POSTS[2]]), outDir, fetchImage: broken });

  assert.equal(run.stats.skipped, 1, 'the failed post is skipped, not fatal');
  assert.equal(run.data.count, 3, 'the other posts are still listed');
  assert.deepEqual(run.data.posts.map((post) => post.id), ['111', '222', '333'], 'the saved post is kept');
  assert.ok(!run.data.posts.some((post) => post.id === '444'));
  for (const name of Object.keys(filesBefore)) {
    assert.ok(name, `${name} is still referenced`);
  }
});

test('a page with no posts is refused, not written', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  await mkdir(path.join(outDir, 'public/data'), { recursive: true });
  await writeFile(path.join(outDir, 'public/data/posts.json'), '{"posts":[{"id":"keep"}]}\n');
  await assert.rejects(
    sync({ html: '<html><body>maintenance</body></html>', outDir, fetchImage: fakeFetchImage() }),
    /no posts/,
  );
  const data = JSON.parse(await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8'));
  assert.equal(data.posts[0].id, 'keep');
});

test('a page that changes shape is refused, not emptied', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  await sync({ html: page, outDir, fetchImage });
  const dataBefore = await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8');

  // The plugin renamed its wrapper: same page, no feed the parser knows.
  await assert.rejects(
    sync({ html: '<div class="instagram-embed">nothing here</div>', outDir, fetchImage }),
    /no posts/,
  );
  assert.equal(await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8'), dataBefore);
});

// One "Load more" fragment, in the plugin's shape.
function fragment(posts) {
  return posts.map(postHtml).join('');
}

function morePage(posts, shouldPaginate = true) {
  return { success: true, data: { html: fragment(posts), feedStatus: { shouldPaginate } } };
}

const MORE = [
  { id: '444', date: '1796550000', permalink: 'https://www.instagram.com/p/DDD/', image: 'https://images.test/d.jpg', caption: 'Older, page two.' },
  { id: '555', date: '1796463600', permalink: 'https://www.instagram.com/p/EEE/', image: 'https://images.test/e.jpg', caption: 'Older still.' },
  { id: '666', date: '1796377200', permalink: 'https://www.instagram.com/p/FFF/', image: 'https://images.test/f.jpg', caption: 'The oldest saved post.' },
];

test('the walk pages back through the feed, one order, no duplicates', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  const requested = [];
  const loadMore = async ({ page: number, offset }) => {
    requested.push({ number, offset });
    if (number === 2) return morePage([MORE[0], MORE[1]]);
    // Page three repeats a post already kept: it must stay one post.
    if (number === 3) return morePage([MORE[2], MORE[0]]);
    return morePage([], false);
  };

  const run = await collect({
    outDir,
    html: page,
    loadMore,
    fetchImage,
    pageDelayMs: 0,
    wait: async () => {},
  });

  assert.deepEqual(requested.map((call) => call.number), [2, 3, 4]);
  assert.deepEqual(requested.map((call) => call.offset), [3, 6, 9]);
  assert.equal(run.data.count, 6, 'three from the page and three new older posts');
  assert.deepEqual(
    run.data.posts.map((post) => post.id),
    ['111', '222', '333', '444', '555', '666'],
    'newest first, each id once',
  );
  assert.equal(run.data.complete, true);
  assert.equal(run.data.limited, false);
  assert.equal(run.data.progress, null);
  assert.equal(run.data.ceiling, MAX_POSTS);
  assert.equal(fetchImage.calls.length, 6, 'one download for each post, no repeat');
  assert.equal((await readdir(path.join(outDir, 'public/img'))).length, 6 * WIDTHS.length);

  // A second walk re-reads the pages but downloads nothing and keeps the order.
  const callsBefore = fetchImage.calls.length;
  const again = await collect({ outDir, html: page, loadMore, fetchImage, pageDelayMs: 0, wait: async () => {} });
  assert.equal(fetchImage.calls.length, callsBefore, 'no photo is downloaded twice');
  assert.equal(again.data.count, 6);
});

test('a walk that stops early saves its place, and the next run carries on', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  let calls = 0;
  const failing = async ({ page: number }) => {
    calls += 1;
    if (number === 2) return morePage([MORE[0], MORE[1]]);
    throw new Error('Load more answered HTTP 503');
  };

  const first = await collect({
    outDir,
    html: page,
    loadMore: failing,
    fetchImage,
    pageDelayMs: 0,
    retries: 1,
    wait: async () => {},
  });
  assert.equal(calls, 2);
  assert.equal(first.data.complete, false);
  assert.deepEqual(first.data.progress, { page: 3, offset: 6, tip: '111' });
  assert.equal(first.data.count, 5);
  const filesAfterStop = await snapshot(path.join(outDir, 'public/img'));

  const requested = [];
  const resumed = async ({ page: number }) => {
    requested.push(number);
    if (number === 3) return morePage([MORE[2]]);
    return morePage([], false);
  };
  const callsBefore = fetchImage.calls.length;
  const second = await collect({
    outDir,
    html: page,
    loadMore: resumed,
    fetchImage,
    pageDelayMs: 0,
    wait: async () => {},
  });

  assert.deepEqual(requested, [3, 4], 'it starts again at the page that failed');
  assert.equal(fetchImage.calls.length, callsBefore + 1, 'only the one new photo is fetched');
  assert.equal(second.data.count, 6);
  assert.equal(second.data.complete, true);
  for (const name of Object.keys(filesAfterStop)) {
    assert.ok(name, `${name} is still referenced`);
  }
});

test('the ceiling keeps the newest posts and says the feed is limited', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  const loadMore = async ({ page: number }) => {
    if (number === 2) return morePage([MORE[0], MORE[1], MORE[2]]);
    return morePage([], false);
  };

  const run = await collect({
    outDir,
    html: page,
    loadMore,
    fetchImage,
    maxPosts: 4,
    pageDelayMs: 0,
    wait: async () => {},
  });

  assert.equal(run.data.count, 4);
  assert.equal(run.data.limited, true);
  assert.equal(run.data.ceiling, 4);
  assert.deepEqual(run.data.posts.map((post) => post.id), ['111', '222', '333', '444']);
  assert.equal((await readdir(path.join(outDir, 'public/img'))).length, 4 * WIDTHS.length, 'the dropped post leaves no photo');
});

test('photos nothing points at are pruned, referenced ones are kept', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  await sync({ html: page, outDir, fetchImage });
  const imgDir = path.join(outDir, 'public/img');
  await writeFile(path.join(imgDir, 'orphan-999.jpg'), sourcePhoto);

  const run = await sync({ html: page, outDir, fetchImage });
  assert.equal(run.stats.removed, 1);
  const files = await readdir(imgDir);
  assert.ok(!files.includes('orphan-999.jpg'));
  assert.equal(files.length, 3 * WIDTHS.length);
});
