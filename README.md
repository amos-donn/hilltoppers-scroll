# Hilltoppers Scroll

Saint Johnsbury Academy's Instagram posts (`@stjacademy`) as a one-post-per-screen
scroll, built as a Topping for the Hilltoppers shell.

- Live: <https://hilltoppers-scroll-32rkdu.freebuff.site>
- Preview: <https://hilltoppers-scroll-32rkdu-preview.freebuff.site>
- Repo: <https://github.com/amos-donn/hilltoppers-scroll>

## What it does

One flick moves one post. A wheel notch, an arrow key or a swipe each move
exactly one post, at any speed. Momentum is ignored. Photos are full bleed at
their real shape, with a caption band under them that carries the date and a
link to that post on Instagram.

The page holds the whole feed it can reach, newest first, not one page of it.
It keeps at most **2,000 posts** (the ceiling; the newest ones win, and the
footer says "Showing the newest 2,000 posts" when it is reached). The footer
always reports the honest count: posts shown, posts the account has, and when
the feed was last checked.

Today the school's page offers about 500 posts: the feed widget keeps its
newest 500 and stops, even though the account has about 3,300. The Scroll shows
every post the page gives it, and every new post adds one, so the saved list
grows past 500 over time as older posts leave the school's window. The 2,000
ceiling is the hard stop; the footer says so when it is reached.

Only a few posts are in the page at any moment: the posts around the screen, so
a feed of thousands stays fast. A photo that scrolls back into view is the same
saved file, so the browser serves it from its cache. The page reads one data
file and the saved photos. A page view never touches the school's server.

## The pipeline

`scripts/sync.mjs` does the whole job:

1. Fetch the mashup page once (`https://stjacademy.org/.../social-media-mashup/`).
2. Parse the first page of the Instagram feed (and the Facebook feed, which
   mirrors it).
3. Press the feed's own "Load more" from the page's own attributes, and read
   every post it adds. Repeat, page after page, until the page runs out (today
   after about 500 posts), the pages stop adding posts, or the 2,000-post
   ceiling is reached. One order, newest first, de-duplicated by post id.
4. Compare with `public/data/posts.json`, keeping older posts instead of
   replacing them.
5. For each post that has no saved photo, download the best image and resize it
   with `sharp` to 640 and 1080 px wide, keeping the real aspect ratio, never
   cropping and never upscaling. Saved files are named `<post id>-<width>.jpg`.
6. Skip a post whose photo cannot be saved; the walk carries on. A post with no
   caption is fine.
7. Save progress after every page: the photos are already written, and
   `progress` in the data file says which page to ask for next.
8. Delete only photos that nothing points at any more.

A saved photo is never downloaded or resized a second time. A run that finds
nothing new writes nothing but the data file's `readAt`. If the first page cannot
be read, or comes back in a shape the parser does not know, the run leaves the
last good data and photos alone.

### Running it

```sh
npm install
npm run sync          # fetch the page and walk the whole feed
npm test              # the tests, including the pipeline proof below
npm run fetch-page    # optional: save the page to research/mashup.html for tests
```

`npm run sync -- --html research/mashup.html` runs the same job against a saved
copy of the page instead of the live one (one page only, since a saved copy
cannot answer "Load more"). `npm run sync -- --max 50` sets a lower ceiling for a
short test.

### The schedule

`.github/workflows/sync.yml` runs `npm run sync` once a day at 09:17 UTC, and can
be run by hand from the Actions tab ("Run workflow"). Both paths do exactly the
same thing; the workflow commits `public/data/posts.json` and `public/img` when
something changed, and does nothing on a day with no new posts.

The first run walks the whole feed and can take a while. Later runs read the new
pages and stop at the first page that only holds posts it already has. A run may
be split across days: `progress` in the data file means the next run carries on
from the page that stopped, and never redoes a saved photo. The workflow allows
180 minutes for a run.

It costs nothing: GitHub Actions is free for a public repo, the daily run reads
a few hundred pages at most, and the site runs on a free Workers plan with no
card and no API key. The page's "Check for new posts" button is the manual
check; it reads the newest page through the site's own Worker and adds new posts
to the saved copy without dropping older ones.

### The first run on a feed with a new post

A post the pipeline has never seen has no saved photo, so it is downloaded once,
resized to both widths, and added to the data file at the top (newest first).
Every other post keeps the exact files it had. The test below proves it.

### Proof

`test/pipeline.test.mjs` builds pages in the school's shape, then:

1. Runs the pipeline from empty: 3 posts, 3 downloads, 6 resized files.
2. Runs it again: 0 downloads, 0 resizes, and every file's hash and mtime is
   unchanged.
3. Adds one post the pipeline has never seen and runs again: exactly 1 download,
   exactly 2 new files, and every earlier file is byte-identical and untouched.
4. Walks three "Load more" pages: 6 posts, in date order, a repeated post kept
   once, one download per post.
5. Stops a walk at a failing page: the place is saved, and the next walk starts
   at that page and fetches only the one photo still missing.
6. Hits the ceiling: the newest posts are kept, the rest are dropped, and their
   photos are deleted.
7. Skips a post whose photo fails, and still saves the rest of the page.

It also covers a changed caption (photo kept), a page with no posts (refused,
not written), a page that changes shape, and pruning.

## Layout

```
src/parser.js        page and "Load more" parsing, no dependencies
src/worker.js        feed API, photo route, static files
scripts/sync.mjs     the pipeline (CLI and scheduled job)
public/              the page: index.html, app.css, app.js, snap.js, frame.js
public/data/         posts.json, written by the pipeline
public/img/          resized photos, written by the pipeline
test/                pipeline, parser, snap and worker tests
```

The Topping frame protocol is `hilltoppers-topping-v1`, the same one the menu
topping uses: the page reports its height only when the shell asks for
`heightMode: 'content'`, and works alone in a tab with nothing extra.

## Credit

Photos and words belong to Saint Johnsbury Academy. This page shows them with a
link back to each post and does not edit them.
