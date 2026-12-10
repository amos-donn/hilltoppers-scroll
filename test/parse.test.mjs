import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parseMashup,
  parseInstagram,
  parseFacebook,
  parseFeedMeta,
  parseLoadMore,
  readJpegSize,
  captionFromHtml,
  decodeEntities,
} from '../src/parser.js';

const root = path.resolve(import.meta.dirname, '..');

// The saved page is a build artefact. `npm run fetch-page` makes it. The tests
// that need the real page skip without it; the synthetic ones always run.
let html = '';
try {
  html = await readFile(path.join(root, 'research/mashup.html'), 'utf8');
} catch {
  html = '';
}
const skip = html ? false : 'run npm run fetch-page to save the page first';
const parsed = parseMashup(html);

test('the saved page has exactly the 12 Instagram posts', { skip }, () => {
  assert.equal(parsed.posts.length, 12);
  assert.equal(new Set(parsed.posts.map((post) => post.id)).size, 12);
});

test('every post has its own permalink, timestamp and photo', { skip }, () => {
  for (const post of parsed.posts) {
    assert.match(post.permalink, /^https:\/\/www\.instagram\.com\/p\/[A-Za-z0-9_-]+\/$/);
    assert.ok(post.postedAt > 0, `post ${post.id} has no date`);
    assert.match(post.image, /^https:\/\//, `post ${post.id} has no photo`);
    assert.ok(post.sizes.length >= 1);
  }
});

test('posts are newest first', { skip }, () => {
  const times = parsed.posts.map((post) => post.postedAt);
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  assert.equal(new Date(times[0]).toISOString().slice(0, 10), '2026-12-09');
  assert.equal(new Date(times.at(-1)).toISOString().slice(0, 10), '2026-11-30');
});

test('the post with an empty caption is kept, with no caption text', { skip }, () => {
  const empty = parsed.posts.find((post) => post.id === '17925200925540616');
  assert.ok(empty, 'empty-caption post is missing');
  assert.equal(empty.caption, '');
  assert.equal(empty.permalink, 'https://www.instagram.com/p/DgdAukyjSiX/');
});

test('the carousel post is marked and keeps its cover photo', { skip }, () => {
  const carousel = parsed.posts.find((post) => post.id === '18112444226572521');
  assert.ok(carousel);
  assert.equal(carousel.type, 'carousel');
  assert.equal(carousel.carousel, 2);
  assert.match(carousel.image, /^https:\/\//);
});

test('captions are plain text, with no markup left', { skip }, () => {
  for (const post of parsed.posts) {
    assert.ok(!/<[a-z/]/i.test(post.caption), `markup in caption of ${post.id}`);
    assert.ok(!post.caption.includes('&nbsp;'));
  }
  const longest = parsed.posts.reduce((a, b) => (a.caption.length > b.caption.length ? a : b));
  assert.ok(longest.caption.length > 900);
});

test('the account total is read from the feed header', { skip }, () => {
  assert.equal(parsed.account, 'stjacademy');
  assert.equal(parsed.accountPosts, 3316);
});

test('the Facebook feed is parsed too, and mirrors the Instagram posts', { skip }, () => {
  const facebook = parseFacebook(html);
  assert.equal(facebook.length, 10);
  for (const post of facebook) {
    assert.ok(post.timestamp > 0);
    assert.match(post.permalink, /^https:\/\/www\.facebook\.com\//);
    assert.match(post.image, /^https:\/\//);
  }
});

test('a synthetic page in the plugin shape is parsed the same way', () => {
  const page = `<div id="sb_instagram"><span class="sbi_posts_count" aria-label="12 posts">12</span>
  <div id="sbi_images" role="list">
    <div class="sbi_item sbi_type_carousel sbi_new" role="listitem" id="sbi_1" data-date="1796828713" data-likes="5" data-comments="2" data-carousel="{&quot;data&quot;:[{&quot;type&quot;:&quot;image&quot;},{&quot;type&quot;:&quot;image&quot;}]}">
      <a class="sbi_photo" href="https://www.instagram.com/p/AAA/" data-full-res="https://cdn.test/a.jpg" data-img-src-set="{&quot;d&quot;:&quot;https://cdn.test/a.jpg&quot;,&quot;640&quot;:&quot;https://cdn.test/a.jpg&quot;}" data-url="https://www.instagram.com/p/AAA/"><img></a>
      <span class="sbi_caption">One &amp; two<br><br>Three</span>
    </div>
    <div class="sbi_item sbi_type_image sbi_new" role="listitem" id="sbi_2" data-date="1796000000">
      <a class="sbi_photo" href="https://www.instagram.com/p/BBB/" data-img-src-set="{&quot;d&quot;:&quot;https://cdn.test/b.jpg&quot;}" data-url="https://www.instagram.com/p/BBB/"><img></a>
    </div>
  </div><div id="sbi_load"></div></div>`;
  const result = parseMashup(page);
  assert.equal(result.posts.length, 2);
  assert.equal(result.posts[0].id, '1');
  assert.equal(result.posts[0].type, 'carousel');
  assert.equal(result.posts[0].carousel, 2);
  assert.equal(result.posts[0].caption, 'One & two\n\nThree');
  assert.equal(result.posts[1].caption, '');
  assert.equal(result.accountPosts, 12);
});

test('the parser finds nothing in an empty or unrelated page', () => {
  assert.deepEqual(parseInstagram('<html><body>nothing</body></html>'), []);
  assert.deepEqual(parseInstagram(''), []);
  assert.equal(parseMashup('<html></html>').posts.length, 0);
});

test('a Load more answer is read, and says whether more follow', () => {
  const html = `<div class="sbi_item sbi_type_image" role="listitem" id="sbi_900" data-date="1700000000">
    <a class="sbi_photo" data-url="https://www.instagram.com/p/ZZZ/" data-img-src-set="{&quot;d&quot;:&quot;https://cdn.test/z.jpg&quot;}"><img></a>
    <span class="sbi_caption">Older post</span></div>`;
  const more = parseLoadMore({ success: true, data: { html, feedStatus: { shouldPaginate: true } } });
  assert.equal(more.posts.length, 1);
  assert.equal(more.posts[0].id, '900');
  assert.equal(more.posts[0].caption, 'Older post');
  assert.equal(more.posts[0].permalink, 'https://www.instagram.com/p/ZZZ/');
  assert.match(more.posts[0].image, /^https:\/\//);
  assert.equal(more.shouldPaginate, true);

  assert.equal(parseLoadMore({ data: { html: '', feedStatus: {} } }).shouldPaginate, false);
  assert.equal(parseLoadMore({ data: { html: '<p>not a feed</p>' } }).posts.length, 0);
});

test('the feed attributes needed to ask for more are read from the page', () => {
  const meta = parseFeedMeta(`<div id="sb_instagram" data-postid="9359" data-feedid="*1" data-locatornonce="abc123" data-shortcode-atts="{&quot;feed&quot;:&quot;1&quot;}"></div><script>var sbiajaxurl = "https://example.test/admin-ajax.php";</script>`);
  assert.deepEqual(meta, {
    nonce: 'abc123',
    postId: '9359',
    feedId: '*1',
    atts: '{"feed":"1"}',
    ajaxUrl: 'https://example.test/admin-ajax.php',
  });
});

test('entities and line breaks decode the way the page means them', () => {
  assert.equal(decodeEntities('St. Johnsbury &amp; Hanover'), 'St. Johnsbury & Hanover');
  assert.equal(captionFromHtml('One<br><br>Two &amp; three'), 'One\n\nTwo & three');
  assert.equal(captionFromHtml('&#8217;15'), '\u201915');
});

test('a JPEG header read gives honest width and height', () => {
  const header = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x02, 0xd0, 0x00, 0x00,
  ]);
  assert.deepEqual(readJpegSize(new Uint8Array(header)), { width: 720, height: 720 });
  assert.equal(readJpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null);
});
