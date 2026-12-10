// Parses the Saint Johnsbury Academy social media mashup page.
//
// The page is server-rendered WordPress HTML with two plugin feeds:
//   #sb_instagram  (Smash Balloon Instagram Feed Pro 6.17.1)
//   .cff-item      (Custom Facebook Feed)
// Both are parsed with string splitting only. No DOM, no dependencies, so the
// same code runs in a Worker, in Node for tests, and in the build script.
//
// This module never fetches anything. Callers give it HTML.

const NAMED = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  rsquo: '\u2019',
  lsquo: '\u2018',
  rdquo: '\u201d',
  ldquo: '\u201c',
};

export function decodeEntities(text) {
  if (!text) return '';
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const named = NAMED[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

// Captions are stored as HTML fragments. Keep paragraph breaks, drop the rest.
export function captionFromHtml(fragment) {
  if (!fragment) return '';
  const withBreaks = String(fragment)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(withBreaks)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function attribute(tag, name) {
  const match = tag.match(new RegExp(name + '="([^"]*)"', 'i'));
  return match ? decodeEntities(match[1]) : '';
}

// Sizes shipped by the plugin: {d,150,320,640}. On this page all four keys hold
// the same full-resolution URL, so "largest" means "the only one".
function srcSetFrom(tag) {
  const raw = attribute(tag, 'data-img-src-set');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const set = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!set || typeof set !== 'object') return [];
    return Object.entries(set)
      .filter(([, url]) => typeof url === 'string' && url.startsWith('http'))
      .map(([key, url]) => ({ width: Number(key.replace(/\D/g, '')) || 0, url }));
  } catch {
    return [];
  }
}

export function largestImage(sizes) {
  const list = [...(sizes || [])].sort((a, b) => b.width - a.width);
  return list[0]?.url || '';
}

// Works on a whole page and on one "Load more" fragment: both carry the same
// <div class="sbi_item ..."> markup, with no outer wrapper needed.
export function parseInstagramItems(html) {
  const items = String(html || '').split('<div class="sbi_item ').slice(1);

  const posts = [];
  for (const item of items) {
    const idMatch = item.match(/id="sbi_(\d+)"/);
    if (!idMatch) continue;
    const id = idMatch[1];

    const dateMatch = item.match(/data-date="(\d+)"/);
    const postedAt = dateMatch ? Number(dateMatch[1]) * 1000 : 0;
    if (!postedAt) continue;

    // The split above removed `<div class="sbi_item `, so the item starts with
    // its type class.
    const typeMatch = item.match(/^sbi_type_([a-z]+)/);
    const type = typeMatch ? typeMatch[1] : 'image';

    const linkTag = item.match(/<a[^>]*class="sbi_photo"[^>]*>/i) ||
      item.match(/<a[^>]*data-url="[^"]*"[^>]*>/i) || [''];
    const permalink = attribute(linkTag[0], 'data-url') ||
      attribute(linkTag[0], 'href');

    const captionMatch = item.match(/<span[^>]*class="sbi_caption"[^>]*>([\s\S]*?)<\/span>/i);
    const caption = captionMatch ? captionFromHtml(captionMatch[1]) : '';

    const likesMatch = item.match(/data-likes="(\d*)"/);
    const commentsMatch = item.match(/data-comments="(\d*)"/);

    const photoTag = item.match(/<a[^>]*data-full-res="[^"]*"[^>]*>/i) || linkTag;
    const sizes = srcSetFrom(photoTag[0]);

    // A carousel carries its extra images in data-carousel; the first image is
    // still the cover, which is what the deck shows.
    let carousel = 0;
    const carouselMatch = item.match(/data-carousel="([\s\S]*?)"(?=\s|>)/);
    if (carouselMatch) {
      try {
        const parsed = JSON.parse(decodeEntities(carouselMatch[1]));
        carousel = Array.isArray(parsed?.data) ? parsed.data.length : 0;
      } catch {
        carousel = 0;
      }
    }

    posts.push({
      id,
      type,
      postedAt,
      permalink,
      caption,
      carousel,
      likes: likesMatch && likesMatch[1] ? Number(likesMatch[1]) : null,
      comments: commentsMatch && commentsMatch[1] ? Number(commentsMatch[1]) : null,
      image: largestImage(sizes),
      sizes,
    });
  }

  posts.sort((a, b) => b.postedAt - a.postedAt);
  return posts;
}

export function parseInstagram(html) {
  return parseInstagramItems(html);
}

// Everything needed to ask the plugin for the next page of posts, read from the
// feed's own attributes on the page.
export function parseFeedMeta(html) {
  const start = html.indexOf('id="sb_instagram"');
  const tag = start === -1 ? '' : html.slice(start, html.indexOf('>', start) + 1);
  const attribute = (name) => {
    const match = tag.match(new RegExp(name + '="([^"]*)"', 'i'));
    return match ? decodeEntities(match[1]) : '';
  };
  const ajax = html.match(/var sbiajaxurl = "([^"]+)"/);
  return {
    nonce: attribute('data-locatornonce'),
    postId: attribute('data-postid'),
    feedId: attribute('data-feedid') || '*1',
    atts: attribute('data-shortcode-atts') || '{"feed":"1"}',
    ajaxUrl: ajax ? decodeEntities(ajax[1]) : 'https://stjacademy.org/wp-admin/admin-ajax.php',
  };
}

// A "Load more" answer: the next posts as an HTML fragment, and whether the
// plugin says there are more after them.
export function parseLoadMore(payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : null;
  if (!data) return { html: '', posts: [], shouldPaginate: false };
  const html = typeof data.html === 'string' ? data.html : '';
  return {
    html,
    posts: parseInstagramItems(html),
    shouldPaginate: Boolean(data.feedStatus?.shouldPaginate),
  };
}

export function parseFacebook(html) {
  const start = html.indexOf('cff-posts-wrap');
  const region = start === -1 ? '' : html.slice(start);
  const items = region.split('<div role="listitem" class="cff-item ').slice(1);

  const posts = [];
  for (const item of items) {
    const tsMatch = item.match(/data-cff-timestamp="(\d+)"/);
    if (!tsMatch) continue;
    const linkMatch = item.match(/href="(https:\/\/www\.facebook\.com\/[^"]+)"/);
    const sizes = srcSetFrom(item);
    posts.push({
      timestamp: Number(tsMatch[1]) * 1000,
      permalink: linkMatch ? decodeEntities(linkMatch[1]) : '',
      image: largestImage(sizes),
      sizes,
    });
  }
  posts.sort((a, b) => b.timestamp - a.timestamp);
  return posts;
}

export function parseAccountCount(html) {
  // The feed header carries e.g. aria-label="3316 posts".
  const match = html.match(/aria-label="([\d,]+) posts"/i);
  return match ? Number(match[1].replace(/,/g, '')) : null;
}

// Facebook posts mirror most Instagram posts, one to two minutes apart. A close
// timestamp match lets us use Facebook's smaller 1080 px copy of the same photo
// instead of Instagram's 2048 px original.
export function matchFacebook(igPost, facebook, toleranceMs = 5 * 60 * 1000) {
  if (!igPost || !facebook?.length) return null;
  let best = null;
  let bestGap = Infinity;
  for (const post of facebook) {
    const gap = Math.abs(post.timestamp - igPost.postedAt);
    if (gap <= toleranceMs && gap < bestGap && post.image) {
      best = post;
      bestGap = gap;
    }
  }
  return best;
}

export function parseMashup(html) {
  const posts = parseInstagram(html);
  const facebook = parseFacebook(html);
  return {
    account: 'stjacademy',
    accountPosts: parseAccountCount(html),
    posts,
    facebook,
  };
}

// Minimal JPEG header read, so a stored image can carry honest width and height
// attributes. Returns null for anything that is not a JPEG.
export function readJpegSize(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker >= 0xc0 && marker <= 0xc3) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      return width && height ? { width, height } : null;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}
