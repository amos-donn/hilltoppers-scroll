// The sync pipeline. One job, run by hand or by the daily schedule:
//
//   fetch the mashup page once -> parse -> compare with what is saved ->
//   download and resize only the photos that are new or missing ->
//   write public/data/posts.json -> prune photos nothing points at.
//
// A photo that is already saved is never downloaded or resized again. The page
// reads only the data file and the saved photos, so a page view never touches
// the school's server.

import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { parseMashup, matchFacebook, readJpegSize } from '../src/parser.js';

export const SOURCE =
  'https://stjacademy.org/a-culture-of-caring-and-respect/sja-news/social-media-mashup/';
export const USER_AGENT =
  'HilltoppersScroll/1.0 (one read a day; https://github.com/amos-donn/hilltoppers-scroll)';
export const WIDTHS = [640, 1080];
export const MAX_POSTS = 24;
const QUALITY = 82;

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function readStore(dataPath) {
  try {
    const raw = await readFile(dataPath, 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data.posts) ? data : { posts: [] };
  } catch {
    return { posts: [] };
  }
}

function record(post, image) {
  return {
    id: post.id,
    permalink: post.permalink,
    postedAt: post.postedAt,
    caption: post.caption,
    type: post.type,
    carousel: post.carousel || 0,
    image: image?.src || null,
    width: image?.width || null,
    height: image?.height || null,
    bytes: image?.bytes || null,
    srcset: image?.srcset || [],
  };
}

// Resize one photo to the widths the page needs. Never upscale, never crop:
// sharp keeps the real aspect ratio, and `withoutEnlargement` keeps a small
// source small.
async function resizePhoto(input, post, imgDir, widths, stats) {
  const variants = [];
  for (const width of widths) {
    const buffer = await sharp(input)
      .rotate()
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality: QUALITY, progressive: true, mozjpeg: true })
      .toBuffer();
    const size = readJpegSize(new Uint8Array(buffer));
    if (!size) throw new Error(`photo ${post.id}: not a JPEG after resize`);
    const name = `${post.id}-${size.width}.jpg`;
    await writeFile(path.join(imgDir, name), buffer);
    stats.resized += 1;
    stats.bytes += buffer.byteLength;
    variants.push({
      src: `/img/${name}`,
      width: size.width,
      height: size.height,
      bytes: buffer.byteLength,
    });
  }
  // A small source can give the same width twice. Keep one of each.
  const unique = variants.filter(
    (variant, index) => variants.findIndex((other) => other.width === variant.width) === index,
  );
  unique.sort((a, b) => b.width - a.width);
  const largest = unique[0];
  return {
    src: largest.src,
    width: largest.width,
    height: largest.height,
    bytes: largest.bytes,
    srcset: unique,
  };
}

export async function sync({
  html,
  outDir,
  fetchImage,
  now = new Date(),
  widths = WIDTHS,
  maxPosts = MAX_POSTS,
  log = () => {},
}) {
  const dataPath = path.join(outDir, 'public/data/posts.json');
  const imgDir = path.join(outDir, 'public/img');
  await mkdir(imgDir, { recursive: true });
  await mkdir(path.dirname(dataPath), { recursive: true });

  const previous = await readStore(dataPath);
  const parsed = parseMashup(html);
  if (!parsed.posts.length) {
    throw new Error('the page has no posts; keeping the saved copy');
  }

  const known = new Map((previous.posts || []).map((post) => [post.id, post]));
  const stats = {
    posts: 0,
    kept: 0,
    added: 0,
    downloaded: 0,
    resized: 0,
    removed: 0,
    bytes: 0,
  };
  const posts = [];

  for (const post of parsed.posts.slice(0, maxPosts)) {
    const old = known.get(post.id);
    // Saved paths look like /img/<id>-<width>.jpg and live under public/.
    const saved = old?.image ? path.join(outDir, 'public', old.image.replace(/^\//, '')) : null;
    const reusable = saved ? await exists(saved) : false;

    if (reusable) {
      // Known post: keep its photo, take the newest words and date.
      posts.push(
        record(post, {
          src: old.image,
          width: old.width,
          height: old.height,
          bytes: old.bytes,
          srcset: old.srcset || [],
        }),
      );
      stats.kept += 1;
      continue;
    }

    const source = matchFacebook(post, parsed.facebook)?.image || post.image;
    if (!source) {
      log(`post ${post.id}: no photo link, listed without a photo`);
      posts.push(record(post, null));
      continue;
    }

    const input = await fetchImage(source, post);
    stats.downloaded += 1;
    const image = await resizePhoto(input, post, imgDir, widths, stats);
    posts.push(record(post, image));
    stats.added += 1;
    log(`post ${post.id}: saved ${image.src} (${image.width}x${image.height})`);
  }

  stats.posts = posts.length;

  // Prune photos nothing points at. Only after a good run with posts in hand.
  const referenced = new Set();
  for (const post of posts) {
    if (post.image) referenced.add(path.basename(post.image));
    for (const variant of post.srcset || []) referenced.add(path.basename(variant.src));
  }
  for (const file of await readdir(imgDir)) {
    if (!file.endsWith('.jpg')) continue;
    if (referenced.has(file)) continue;
    await rm(path.join(imgDir, file), { force: true });
    stats.removed += 1;
  }

  const data = {
    source: SOURCE,
    account: parsed.account,
    accountPosts: parsed.accountPosts,
    count: posts.length,
    readAt: now.toISOString(),
    stale: false,
    staleReason: null,
    posts,
  };
  await writeFile(dataPath, `${JSON.stringify(data, null, 2)}\n`);
  return { data, stats };
}

export async function fetchPage({ fetchImpl = fetch, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(SOURCE, {
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'en-US,en;q=0.8',
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`the school page answered HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchImage(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'image/jpeg,image/*' },
  });
  if (!response.ok) throw new Error(`photo answered HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

function parseArgs(argv) {
  const args = { html: null, out: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--html') args.html = argv[(index += 1)];
    else if (arg === '--out') args.out = argv[(index += 1)];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = args.out ? path.resolve(args.out) : path.resolve(import.meta.dirname, '..');
  const html = args.html ? await readFile(path.resolve(args.html), 'utf8') : await fetchPage();
  const { data, stats } = await sync({
    html,
    outDir: root,
    fetchImage,
    log: (line) => console.log(line),
  });
  console.log(
    `posts ${stats.posts}: ${stats.kept} kept, ${stats.added} added, ` +
      `${stats.downloaded} downloaded, ${stats.resized} resized, ${stats.removed} removed, ` +
      `${(stats.bytes / 1024).toFixed(0)} KiB written`,
  );
  console.log(`read at ${data.readAt}`);
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main().catch((error) => {
    console.error(`sync failed: ${error.message}`);
    console.error('the saved data and photos were left alone');
    process.exitCode = 1;
  });
}
