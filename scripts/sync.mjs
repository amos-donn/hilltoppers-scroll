// The sync pipeline. One job, run by hand or by the daily schedule:
//
//   fetch the mashup page once -> read every post -> walk back through the
//   feed's "Load more" pages until it runs out or the ceiling is reached ->
//   download and resize only the photos that are new or missing -> save
//   progress after every page -> write public/data/posts.json.
//
// A photo that is already saved is never downloaded or resized again. The page
// reads only the data file and the saved photos, so a page view never touches
// the school's server.
//
// A long walk can stop halfway (a crash, a network failure, the workflow time
// limit) without losing the work: `progress` in the data file says which page to
// ask for next, and the next run carries on from there.

import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import {
  parseMashup,
  parseFeedMeta,
  parseLoadMore,
  matchFacebook,
  readJpegSize,
} from '../src/parser.js';

export const SOURCE =
  'https://stjacademy.org/a-culture-of-caring-and-respect/sja-news/social-media-mashup/';
export const USER_AGENT =
  'HilltoppersScroll/1.0 (one read a day; https://github.com/amos-donn/hilltoppers-scroll)';
export const WIDTHS = [640, 1080];
// The ceiling: at most this many posts are kept. Newest first, so a hit ceiling
// keeps the newest posts and drops the oldest ones from the page.
export const MAX_POSTS = 2000;
// Posts the plugin returns per page. The ceiling and the walk use it.
export const PAGE_SIZE = 12;
export const PAGE_DELAY_MS = 500;
const MAX_PAGES = Math.ceil(MAX_POSTS / PAGE_SIZE) + 20;
const QUALITY = 82;
const IMAGE_TIMEOUT_MS = 45000;
const IMAGE_RETRIES = 1;
const IMAGE_CONCURRENCY = 3;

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

// Run `task` over `items`, at most `limit` at a time. Photo downloads are the
// slow part of a long walk, so a few run together.
async function mapLimit(items, limit, task) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await task(items[index], index);
    }
  });
  await Promise.all(workers);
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

// Merge one batch of parsed posts into the saved feed and save the photos the
// batch needs. Previous posts are never dropped for being old: the list is the
// union of what was saved and what was just read, newest first, up to the
// ceiling.
//
// `walk` describes the paging around this batch:
//   { tip, page, offset, complete, limited, stale, staleReason }
export async function sync({
  html,
  outDir,
  fetchImage,
  now = new Date(),
  widths = WIDTHS,
  maxPosts = MAX_POSTS,
  walk = {},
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
  const fresh = new Map(parsed.posts.map((post) => [post.id, post]));
  const ids = new Set([...known.keys(), ...fresh.keys()]);

  const entries = [...ids].map((id) => ({
    id,
    post: fresh.get(id) || known.get(id),
    old: known.get(id) || null,
    // Only this batch carries fresh remote photo links. An older post that is
    // not in the batch has only its saved file path.
    source: fresh.has(id)
      ? matchFacebook(fresh.get(id), parsed.facebook)?.image || fresh.get(id).image || null
      : null,
  }));
  entries.sort(
    (a, b) => b.post.postedAt - a.post.postedAt || String(b.post.id).localeCompare(String(a.post.id)),
  );
  const wanted = entries.slice(0, maxPosts);

  const stats = {
    posts: 0,
    kept: 0,
    added: 0,
    downloaded: 0,
    resized: 0,
    skipped: 0,
    removed: 0,
    bytes: 0,
  };

  const jobs = [];
  for (const entry of wanted) {
    const saved = entry.old?.image
      ? path.join(outDir, 'public', entry.old.image.replace(/^\//, ''))
      : null;
    if (saved && (await exists(saved))) {
      // Known post: keep its photo, take the newest words and date.
      entry.image = {
        src: entry.old.image,
        width: entry.old.width,
        height: entry.old.height,
        bytes: entry.old.bytes,
        srcset: entry.old.srcset || [],
      };
      stats.kept += 1;
      continue;
    }
    if (!entry.source) {
      // A post with no usable photo is skipped, not a reason to fail the run.
      entry.skip = true;
      stats.skipped += 1;
      continue;
    }
    jobs.push(entry);
  }

  await mapLimit(jobs, IMAGE_CONCURRENCY, async (entry) => {
    try {
      const input = await fetchImage(entry.source, entry.post);
      stats.downloaded += 1;
      entry.image = await resizePhoto(input, entry.post, imgDir, widths, stats);
      stats.added += 1;
      log(`post ${entry.post.id}: saved ${entry.image.src} (${entry.image.width}x${entry.image.height})`);
    } catch (error) {
      entry.skip = true;
      stats.skipped += 1;
      log(`post ${entry.post.id}: photo skipped (${error.message})`);
    }
  });

  const posts = wanted.filter((entry) => !entry.skip).map((entry) => record(entry.post, entry.image));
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

  const complete = walk.complete ?? true;
  const data = {
    source: SOURCE,
    account: parsed.account,
    accountPosts: parsed.accountPosts ?? previous.accountPosts ?? null,
    count: posts.length,
    ceiling: maxPosts,
    complete,
    limited: Boolean(walk.limited),
    readAt: now.toISOString(),
    stale: Boolean(walk.stale),
    staleReason: walk.staleReason || null,
    stopped: walk.staleReason || null,
    // The page to ask for next, so a run that stops early can carry on.
    progress:
      complete || !walk.page
        ? null
        : { page: walk.page, offset: walk.offset ?? (walk.page - 1) * PAGE_SIZE, tip: walk.tip ?? null },
    posts,
  };
  await writeFile(dataPath, `${JSON.stringify(data, null, 2)}\n`);
  return { data, stats };
}

// Ask the plugin for one more page. This is the same request its own "Load more"
// button makes, from the page's own attributes, with a short pause between
// pages so a long walk stays gentle.
export async function fetchMorePage({ meta, page, offset, fetchImpl = fetch, timeoutMs = 30000 }) {
  if (!meta?.nonce) throw new Error('the page did not give a Load more token');
  const body = new URLSearchParams({
    action: 'sbi_load_more_clicked',
    offset: String(offset),
    page: String(page),
    feed_id: meta.feedId || '*1',
    atts: meta.atts || '{"feed":"1"}',
    location: '',
    post_id: meta.postId || '',
    current_resolution: 'auto',
    locator_nonce: meta.nonce,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(meta.ajaxUrl, {
      method: 'POST',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      body: body.toString(),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Load more answered HTTP ${response.status}`);
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Load more answered something that is not JSON');
    }
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry(task, { attempts = 2, wait, log = () => {} } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        log(`Load more failed (${error.message}), trying again`);
        await wait(2000 * attempt);
      }
    }
  }
  throw lastError;
}

// The whole walk: first page, then every "Load more" page, one order, newest
// first, de-duplicated by post id. Saves after every page, so the next run can
// carry on from where this one stopped.
export async function collect({
  outDir,
  html = null,
  fetchPage = null,
  loadMore = null,
  fetchImage,
  now = new Date(),
  widths = WIDTHS,
  maxPosts = MAX_POSTS,
  pageDelayMs = PAGE_DELAY_MS,
  retries = 3,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => {},
}) {
  const dataPath = path.join(outDir, 'public/data/posts.json');
  const previous = await readStore(dataPath);

  let first = html;
  if (!first) {
    try {
      first = await fetchPage();
    } catch (error) {
      log(`the school page could not be read: ${error.message}`);
      if (!previous.posts.length) throw error;
      const data = {
        ...previous,
        stale: true,
        staleReason: 'The school page could not be read.',
        stopped: error.message,
      };
      await writeFile(dataPath, `${JSON.stringify(data, null, 2)}\n`);
      return { data, stats: null, stopped: 'fetch' };
    }
  }

  const parsed = parseMashup(first);
  if (!parsed.posts.length) {
    throw new Error('the page has no posts; keeping the saved copy');
  }
  const meta = parseFeedMeta(first);
  const pageSize = parsed.posts.length || PAGE_SIZE;
  const tip = String(parsed.posts[0].id);

  // Carry on from the saved page only when the feed's newest post is the same
  // one it was last time. A new post shifts every page, so then start again.
  const resume =
    previous.progress &&
    !previous.complete &&
    previous.progress.tip === tip &&
    previous.progress.page > 1
      ? previous.progress
      : null;
  if (resume) log(`carrying on from page ${resume.page}`);

  const totals = {
    posts: 0,
    kept: 0,
    added: 0,
    downloaded: 0,
    resized: 0,
    skipped: 0,
    removed: 0,
    bytes: 0,
    pages: 0,
  };
  const addStats = (stats) => {
    if (!stats) return;
    for (const key of ['kept', 'added', 'downloaded', 'resized', 'skipped', 'removed', 'bytes']) {
      totals[key] += stats[key] || 0;
    }
    totals.pages += 1;
  };

  let nextPage = resume ? resume.page : 2;
  let result = await sync({
    html: first,
    outDir,
    fetchImage,
    now,
    widths,
    maxPosts,
    log,
    walk: {
      tip,
      page: nextPage,
      offset: (nextPage - 1) * pageSize,
      complete: false,
      limited: false,
    },
  });
  addStats(result.stats);

  let limited = result.data.count >= maxPosts;
  let complete = false;
  let stopReason = null;

  while (!limited) {
    if (!loadMore) {
      stopReason = 'this page has no Load more link';
      break;
    }
    if (nextPage > MAX_PAGES) {
      limited = true;
      break;
    }
    await wait(pageDelayMs);
    let payload;
    try {
      payload = await withRetry(
        () => loadMore({ meta, page: nextPage, offset: (nextPage - 1) * pageSize }),
        { attempts: retries, wait, log },
      );
    } catch (error) {
      stopReason = error.message;
      break;
    }
    const more = parseLoadMore(payload);
    if (!more.posts.length) {
      complete = true;
      break;
    }
    nextPage += 1;
    result = await sync({
      html: more.html,
      outDir,
      fetchImage,
      now,
      widths,
      maxPosts,
      log,
      walk: {
        tip,
        page: nextPage,
        offset: (nextPage - 1) * pageSize,
        complete: false,
        limited: false,
      },
    });
    addStats(result.stats);
    log(`page ${nextPage - 1}: ${result.data.count} posts saved`);
    if (result.data.count >= maxPosts) {
      limited = true;
      break;
    }
    // The last page can still carry posts and say no more follow. Keep them.
    if (!more.shouldPaginate) {
      complete = true;
      break;
    }
  }

  // Save the walk's end state. Data stays exactly as the last page wrote it.
  const data = {
    ...result.data,
    complete: complete || limited,
    limited,
    progress:
      complete || limited
        ? null
        : { page: nextPage, offset: (nextPage - 1) * pageSize, tip },
    readAt: now.toISOString(),
    stale: false,
    staleReason: null,
    stopped: stopReason,
  };
  await writeFile(dataPath, `${JSON.stringify(data, null, 2)}\n`);
  totals.posts = data.count;
  return { data, stats: totals, stopped: stopReason, complete: complete || limited, limited };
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

export async function fetchImage(url, { fetchImpl = fetch } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= IMAGE_RETRIES + 1; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'image/jpeg,image/*' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`photo answered HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt <= IMAGE_RETRIES) await new Promise((resolve) => setTimeout(resolve, 1500));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function parseArgs(argv) {
  const args = { html: null, out: null, max: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--html') args.html = argv[(index += 1)];
    else if (arg === '--out') args.out = argv[(index += 1)];
    else if (arg === '--max') args.max = Number(argv[(index += 1)]);
  }
  return args;
}

async function folderBytes(dir) {
  let total = 0;
  let files = 0;
  try {
    for (const name of await readdir(dir)) {
      const info = await stat(path.join(dir, name));
      if (!info.isFile()) continue;
      total += info.size;
      files += 1;
    }
  } catch {
    return { bytes: 0, files: 0 };
  }
  return { bytes: total, files };
}

async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const root = args.out ? path.resolve(args.out) : path.resolve(import.meta.dirname, '..');
  const maxPosts = Number.isFinite(args.max) && args.max > 0 ? args.max : MAX_POSTS;

  let output;
  if (args.html) {
    // A saved page is one batch; the walk needs the live feed to page further.
    const html = await readFile(path.resolve(args.html), 'utf8');
    output = await sync({
      html,
      outDir: root,
      fetchImage,
      maxPosts,
      log: (line) => console.log(line),
    });
  } else {
    output = await collect({
      outDir: root,
      fetchPage: () => fetchPage(),
      loadMore: (argsPage) => fetchMorePage(argsPage),
      fetchImage,
      maxPosts,
      log: (line) => console.log(line),
    });
  }

  const { data, stats } = output;
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(0);
  if (stats) {
    console.log(
      `posts ${stats.posts}: ${stats.kept} kept, ${stats.added} added, ` +
        `${stats.downloaded} downloaded, ${stats.resized} resized, ` +
        `${stats.skipped} skipped, ${stats.removed} removed, ` +
        `${(stats.bytes / 1024).toFixed(0)} KiB written`,
    );
  }
  const imgDir = await folderBytes(path.join(root, 'public/img'));
  console.log(
    `walk: ${data.complete ? (data.limited ? 'ceiling reached' : 'reached the oldest post') : 'stopped early, will carry on next run'}`,
  );
  if (data.stopped) console.log(`stopped: ${data.stopped}`);
  console.log(`photos folder: ${imgDir.files} files, ${(imgDir.bytes / 1024 / 1024).toFixed(1)} MiB`);
  console.log(`now holds ${data.count} of ${data.accountPosts ?? '?'} posts, floor ${data.ceiling}`);
  console.log(`read at ${data.readAt} (${seconds}s)`);
  if (data.limited) console.log(`ceiling reached: showing the newest ${data.ceiling} posts`);
}

if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main().catch((error) => {
    console.error(`sync failed: ${error.message}`);
    console.error('the saved data and photos were left alone');
    process.exitCode = 1;
  });
}
