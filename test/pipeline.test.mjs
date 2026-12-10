import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, readdir, stat, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { sync, WIDTHS } from '../scripts/sync.mjs';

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
  return `<html><body><div id="sb_instagram"><span class="sbi_posts_count" aria-label="3316 posts">3,316</span><div id="sbi_images" role="list">${posts.map(postHtml).join('')}</div><div id="sbi_load"></div></div></body></html>`;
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

test('a failed photo download leaves the saved data and photos alone', async () => {
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'scroll-sync-'));
  const fetchImage = fakeFetchImage();
  await sync({ html: page, outDir, fetchImage });
  const dataBefore = await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8');
  const filesBefore = await snapshot(path.join(outDir, 'public/img'));

  const broken = async () => {
    throw new Error('photo answered HTTP 403');
  };
  await assert.rejects(sync({ html: pageWithNewPost, outDir, fetchImage: broken }), /403/);

  assert.equal(await readFile(path.join(outDir, 'public/data/posts.json'), 'utf8'), dataBefore);
  assert.deepEqual(await snapshot(path.join(outDir, 'public/img')), filesBefore);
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
