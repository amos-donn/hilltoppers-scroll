// Walk the whole feed and publish each page as it is found.
//
// The daily job runs this. It reads page one, then every "Load more" page, and
// after each page it writes the data file, commits it with the photos saved so
// far, and pushes. The live site reads the repo, so new posts appear while the
// walk is still going. A run that is cut off leaves everything found so far,
// and the next run starts again from page one (the feed shifts when a new post
// arrives, so a saved page number would skip posts).
//
// `scripts/sync.mjs` holds the parsing, photo work and merging. This file only
// adds the paging loop and the publish step.

import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sync, fetchPage, fetchMorePage, fetchImage, PAGE_SIZE, MAX_POSTS } from './sync.mjs';
import { parseMashup, parseFeedMeta, parseLoadMore } from '../src/parser.js';

const root = path.resolve(import.meta.dirname, '..');
const dataPath = path.join(root, 'public/data/posts.json');

function git(args) {
  execFileSync('git', args, { cwd: root, stdio: 'inherit' });
}

// Write the data file, then commit and push it with the photos it points at.
async function publish(data) {
  await writeFile(dataPath, `${JSON.stringify(data, null, 2)}\n`);
  git(['add', '--', 'public/data/posts.json', 'public/img']);
  const status = execFileSync(
    'git',
    ['status', '--porcelain', '--', 'public/data/posts.json', 'public/img'],
    { cwd: root, encoding: 'utf8' },
  );
  if (!status.trim()) return;
  git(['commit', '-m', `Sync posts: ${data.count} saved`]);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      git(['push']);
      return;
    } catch {
      if (attempt === 3) throw new Error('git push failed three times');
      git(['pull', '--rebase', '--autostash']);
    }
  }
}

const first = await fetchPage();
const parsed = parseMashup(first);
if (!parsed.posts.length) throw new Error('the page has no posts; keeping the saved copy');
const meta = parseFeedMeta(first);
const pageSize = parsed.posts.length || PAGE_SIZE;
const tip = String(parsed.posts[0].id);

let page = 2;
let result = await sync({
  html: first,
  outDir: root,
  fetchImage,
  walk: { tip, page, offset: pageSize, complete: false },
});
await publish({ ...result.data, walking: true });
console.log(`page 1: ${result.data.count} posts saved`);

while (result.data.count < MAX_POSTS) {
  const payload = await fetchMorePage({ meta, page, offset: (page - 1) * pageSize });
  const more = parseLoadMore(payload);
  if (!more.posts.length) break;
  page += 1;
  result = await sync({
    html: more.html,
    outDir: root,
    fetchImage,
    walk: { tip, page, offset: (page - 1) * pageSize, complete: false },
  });
  await publish({ ...result.data, walking: true });
  console.log(`page ${page - 1}: ${result.data.count} posts saved`);
  if (!more.shouldPaginate) break;
}

await publish({
  ...result.data,
  complete: true,
  walking: false,
  progress: null,
  readAt: new Date().toISOString(),
});
console.log(`done: ${result.data.count} posts`);
