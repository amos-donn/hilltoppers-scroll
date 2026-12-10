# Hilltoppers Scroll

Saint Johnsbury Academy's Instagram posts (`@stjacademy`) as a one-post-per-screen
scroll, built as a Topping for the Hilltoppers shell.

- Live: <https://hilltoppers-scroll-32rkdu.freebuff.site>
- Preview: <https://hilltoppers-scroll-32rkdu-preview.freebuff.site>

## What it does

One flick moves one post. A wheel notch, an arrow key or a swipe each move
exactly one post, at any speed. Momentum is ignored. Photos are full bleed at
their real shape, with a caption band under them that carries the date and a
link to that post on Instagram. The latest 12 posts show, newest first.

The page reads one data file and the saved photos. A page view never touches the
school's server.

## The pipeline

`scripts/sync.mjs` does the whole job:

1. Fetch the mashup page once (`https://stjacademy.org/.../social-media-mashup/`).
2. Parse the Instagram feed (and the Facebook feed, which mirrors it).
3. Compare with `public/data/posts.json`.
4. For each post that has no saved photo, download the best image and resize it
   with `sharp` to 640 and 1080 px wide, keeping the real aspect ratio, never
   cropping and never upscaling. Saved files are named `<post id>-<width>.jpg`.
5. Write `public/data/posts.json` with the width, height and byte size of every
   photo, newest first, with the honest count.
6. Delete only photos that nothing points at any more.

A saved photo is never downloaded or resized a second time. If the fetch fails,
or the page comes back in a shape the parser does not know, the run stops with
an error and leaves the last good data and photos alone.

### Running it

```sh
npm install
npm run sync          # fetch the page and update the posts
npm test              # the tests, including the pipeline proof below
npm run fetch-page    # optional: save the page to research/mashup.html for tests
```

`npm run sync -- --html research/mashup.html` runs the same job against a saved
copy of the page instead of the live one.

### The schedule

`.github/workflows/sync.yml` runs `npm run sync` once a day at 09:17 UTC, and can
be run by hand from the Actions tab ("Run workflow"). Both paths do exactly the
same thing; the workflow commits `public/data/posts.json` and `public/img` when
something changed, and does nothing on a day with no new posts.

It costs nothing: GitHub Actions is free for a public repo, the cron job takes
under a minute, and the site runs on a free Workers plan with no card and no API
key.

### The first run on a feed with a new post

A post the pipeline has never seen has no saved photo, so it is downloaded once,
resized to both widths, and added to the data file at the top (newest first).
Every other post keeps the exact files it had.

### Proof

`test/pipeline.test.mjs` builds a page in the school's shape, then:

1. Runs the pipeline from empty: 3 posts, 3 downloads, 6 resized files.
2. Runs it again: 0 downloads, 0 resizes, and every file's hash and mtime is
   unchanged.
3. Adds one post the pipeline has never seen and runs again: exactly 1 download,
   exactly 2 new files, and every earlier file is byte-identical and untouched.

It also covers a changed caption (photo kept), a failed photo download (data and
photos kept), a page with no posts (refused, not written), and pruning.

## Layout

```
src/parser.js        page parsing, no dependencies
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
