// Cloudflare Worker for Telegram inline bot returning SevenTV GIFs
// Env bindings (set with wrangler):
// - BOT_TOKEN (secret)
// - WEBHOOK_SECRET (path segment to validate webhook URL)
// - RESULTS_LIMIT (optional, default 3)

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      // Light debug endpoint: GET /debug?q=catJAM[&page=1][&limit=N][&v=1]
      // Returns EXACTLY the payload we send to Telegram (1:1 wire format)
      if (request.method === 'GET' && url.pathname === '/debug') {
        const q = (url.searchParams.get('q') || '').trim();
        const limit = Number(url.searchParams.get('limit') || env.RESULTS_LIMIT || 3);
        const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
        const verbose = url.searchParams.get('v') === '1';
        if (!q) return jsonResponse({ ok: true, results: [] });
        const diag = { attempts: [] };
        const payload = await buildInlinePayload(env, q, page, limit, diag);
        return jsonResponse({ ok: true, payload, diag: verbose ? diag : undefined });
      }
      // Validate webhook path: /webhook/<secret>
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length < 2 || parts[0] !== 'webhook') {
        return new Response('ok', { status: 200 });
      }
      const secretOk = env.WEBHOOK_SECRET && parts[1] === env.WEBHOOK_SECRET;
      if (!secretOk) return new Response('forbidden', { status: 403 });

      if (request.method !== 'POST') return new Response('method', { status: 405 });
      const update = await request.json().catch(() => ({}));

      // Handle inline queries only
      const iq = update.inline_query;
      if (!iq || !iq.id) return new Response('ok', { status: 200 });
      const query = (iq.query || '').trim();
      const offsetRaw = (iq.offset || '').trim();
      const page = Math.max(1, parseInt(offsetRaw || '1', 10) || 1);
      if (!query) {
        console.log('inline: empty query, answering 0 results');
        await answerInline(env, iq.id, []);
        return new Response('ok', { status: 200 });
      }

      // Prepare payload and answer
      const payload = await buildInlinePayload(env, query, page);
      console.log(`inline: q="${query}" len=${payload.results.length} next=${payload.next_offset || ''}`);
      await answerInline(env, iq.id, payload.results, payload.next_offset);
      return new Response('ok', { status: 200, headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      console.log('worker error', String(e && e.stack || e));
      // Always respond 200 to avoid Telegram retries storm
      return new Response('ok', { status: 200 });
    }
  },
};

async function searchSevenTV(q, perPage, diag, page = 1) {
  const endpoint = 'https://api.7tv.app/v4/gql';

  // attempt 1: search.all
  let j = await gql(endpoint,
    'query SearchAll($q:String,$page:Int,$perPage:Int){ search { all(query:$q, page:$page, perPage:$perPage) { emotes { items { id defaultName flags { animated } images { url mime width height size } } } } } }',
    { q, page, perPage }
  );
  let items = j?.data?.search?.all?.emotes?.items || [];
  diag && diag.attempts.push({
    name: 'search.all',
    count: items.length,
    ok: j && !j.errors && j.__status === 200,
    status: j?.__status || null,
    error: (j?.errors && j.errors[0]?.message) || j?.parseError || null,
  });
  if (items.length > 0) return items;

  // attempt 2: try lowercase query
  const ql = (q || '').toLowerCase();
  if (ql && ql !== q) {
    j = await gql(endpoint,
      'query SearchAll($q:String,$page:Int,$perPage:Int){ search { all(query:$q, page:$page, perPage:$perPage) { emotes { items { id defaultName flags { animated } images { url mime width height size } } } } } }',
      { q: ql, page, perPage }
    );
    items = j?.data?.search?.all?.emotes?.items || [];
    diag && diag.attempts.push({
      name: 'search.all(lower)',
      count: items.length,
      ok: j && !j.errors && j.__status === 200,
      status: j?.__status || null,
      error: (j?.errors && j.errors[0]?.message) || j?.parseError || null,
    });
    if (items.length > 0) return items;
  }

  // attempt 3: emotes.search (may fail sometimes, but try)
  j = await gql(endpoint,
    'query EmoteSearch($q:String,$page:Int,$perPage:Int){ emotes { search(query:$q, page:$page, perPage:$perPage, sort:{ sortBy: NAME_ALPHABETICAL, order: ASCENDING }) { items { id defaultName flags { animated } images { url mime width height size } } } } }',
    { q, page, perPage }
  );
  items = j?.data?.emotes?.search?.items || [];
  diag && diag.attempts.push({
    name: 'emotes.search',
    count: items.length,
    ok: j && !j.errors && j.__status === 200,
    status: j?.__status || null,
    error: (j?.errors && j.errors[0]?.message) || j?.parseError || null,
  });
  if (items.length > 0) return items;

  // attempt 4: emotes.search with lowercase
  if (ql) {
    j = await gql(endpoint,
      'query EmoteSearch($q:String,$page:Int,$perPage:Int){ emotes { search(query:$q, page:$page, perPage:$perPage, sort:{ sortBy: NAME_ALPHABETICAL, order: ASCENDING }) { items { id defaultName flags { animated } images { url mime width height size } } } } }',
      { q: ql, page, perPage }
    );
    items = j?.data?.emotes?.search?.items || [];
    diag && diag.attempts.push({
      name: 'emotes.search(lower)',
      count: items.length,
      ok: j && !j.errors && j.__status === 200,
      status: j?.__status || null,
      error: (j?.errors && j.errors[0]?.message) || j?.parseError || null,
    });
  }
  return items || [];
}

async function gql(endpoint, query, variables) {
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
      'origin': 'https://7tv.app',
      'referer': 'https://7tv.app/',
    },
    body: JSON.stringify({ query, variables }),
    cf: { cacheTtl: 120, cacheEverything: false },
  });
  const status = resp.status;
  const text = await resp.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (_) {
    json = { parseError: text?.slice(0, 400) };
  }
  json.__status = status;
  return json;
}

// Build the exact payload used for Telegram answerInlineQuery
async function buildInlinePayload(env, query, page = 1, limitOverride, diag) {
  const limit = Number(limitOverride ?? env.RESULTS_LIMIT ?? 3) || 3;
  const perPage = Math.min(limit * 2, 20);
  const items = await searchSevenTV(query, perPage, diag, page);
  const results = buildResults(items, query, limit, {
    gifMaxBytes: Number(env.GIF_MAX_BYTES || 10_000_000),
    photoMaxBytes: Number(env.PHOTO_MAX_BYTES || 10_000_000),
    gifThumbMode: String(env.GIF_THUMB_MODE || 'gif'),
    urlBusting: String(env.URL_BUSTING || '0') === '1',
  });
  const next_offset = results.length >= limit ? String(page + 1) : '';
  return {
    results,
    cache_time: Number(env.CACHE_TIME || 1),
    is_personal: true,
    next_offset,
  };
}

function buildResults(items, query, limit, opts) {
  const GIF_MAX = (opts && opts.gifMaxBytes) || 10_000_000; // 10MB default per TG spec
  const PHOTO_MAX = (opts && opts.photoMaxBytes) || 10_000_000;
  const GIF_THUMB_MODE = (opts && opts.gifThumbMode) || 'gif'; // gif | png
  const URL_BUSTING = !!(opts && opts.urlBusting);
  const results = [];
  for (const it of items) {
    const images = Array.isArray(it?.images) ? it.images : [];
    const title = it?.defaultName || it?.id || query;

    // Always try GIF first (max size). If none, fall back to best static (max size).
    const g = selectGif(images, GIF_MAX);
    if (g) {
      let { url: gifUrl, w, h } = g;
      const varSuffix = (gifUrl.match(/\/(\dx)\.gif$/) || [,'gif'])[1] || 'gif';
      if (URL_BUSTING) gifUrl = gifUrl + `?cb=${varSuffix}`;
      let thumbUrl = gifUrl;
      let thumbMime;
      if (GIF_THUMB_MODE === 'png') {
        const png = selectStaticPreviewPNG(images);
        if (png) thumbUrl = URL_BUSTING ? (png + `?cb=${varSuffix}`) : png;
        thumbMime = 'image/png';
      } else {
        thumbMime = 'image/gif';
      }
      results.push({
        type: 'gif',
        id: `${it.id}-${varSuffix}`,
        gif_url: gifUrl,
        thumbnail_url: thumbUrl,
        thumbnail_mime_type: thumbMime,
        title,
        caption: title,
        gif_width: w || undefined,
        gif_height: h || undefined,
      });
      if (results.length >= limit) break;
      continue;
    }

    const ph = selectPhoto(images, PHOTO_MAX);
    if (ph) {
      let { url: photoUrl, w, h } = ph;
      const varSuffix = (photoUrl.match(/\/(\dx)\.(png|jpg)$/) || [,'ph'])[1] || 'ph';
      if (URL_BUSTING) photoUrl = photoUrl + `?cb=${varSuffix}`;
      results.push({
        type: 'photo',
        id: `${it.id}-${varSuffix}`,
        photo_url: photoUrl,
        thumbnail_url: photoUrl,
        title,
        caption: title,
        photo_width: w || undefined,
        photo_height: h || undefined,
      });
      if (results.length >= limit) break;
    }
  }
  return results;
}

function selectGif(images, maxBytes) {
  const gifs = images.filter((im) => im?.mime === 'image/gif' && typeof im?.url === 'string' && (typeof im.size !== 'number' || im.size <= maxBytes));
  if (!gifs.length) return null;
  // Prefer highest resolution: 4x -> 3x -> 2x -> 1x, fallback to largest by width
  const order = ['/4x.gif', '/3x.gif', '/2x.gif', '/1x.gif'];
  for (const suf of order) {
    const im = gifs.find((g) => g.url.endsWith(suf));
    if (im) return { url: im.url, w: im.width, h: im.height };
  }
  gifs.sort((a, b) => (b.width || 0) - (a.width || 0) || (b.height || 0) - (a.height || 0));
  const im = gifs[0];
  return { url: im.url, w: im.width, h: im.height };
}

function selectThumb(images) {
  const candidates = images.filter((im) => im && typeof im.url === 'string' && (im.mime === 'image/png' || im.mime === 'image/webp' || im.mime === 'image/avif'));
  if (!candidates.length) return null;
  const score = (im) => (im.url.includes('static') ? 10 : 0) + (im.mime === 'image/png' ? 5 : im.mime === 'image/webp' ? 4 : 0) + (im.url.includes('/2x') ? 2 : 0);
  candidates.sort((a, b) => score(b) - score(a));
  return candidates[0]?.url || null;
}

function selectPhoto(images, maxBytes) {
  // Prefer highest resolution PNG/JPEG by suffix: 4x -> 3x -> 2x -> 1x; fallback to largest by width.
  const allowed = ['image/png', 'image/jpeg'];
  const candidates = images.filter((im) => im && typeof im.url === 'string' && allowed.includes(im.mime) && (typeof im.size !== 'number' || im.size <= maxBytes));
  if (!candidates.length) return null;
  const orders = ['/4x.png', '/4x.jpg', '/3x.png', '/3x.jpg', '/2x.png', '/2x.jpg', '/1x.png', '/1x.jpg'];
  for (const suf of orders) {
    const im = candidates.find((c) => c.url.endsWith(suf));
    if (im) return { url: im.url, w: im.width, h: im.height };
  }
  candidates.sort((a, b) => (b.width || 0) - (a.width || 0) || (b.height || 0) - (a.height || 0));
  const im = candidates[0];
  return { url: im.url, w: im.width, h: im.height };
}

// Prefer static PNG/JPEG for GIF thumbnails; Telegram may drop WEBP/AVIF thumbs
function selectStaticThumb(images) {
  const candidates = images.filter(
    (im) => im && typeof im.url === 'string' && (im.mime === 'image/png' || im.mime === 'image/jpeg')
  );
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.width || 0) - (a.width || 0) || (b.height || 0) - (a.height || 0));
  return candidates[0]?.url || null;
}

// Prefer SevenTV static PNG preview if available (4x_static.png -> 3x -> 2x -> 1x)
function selectStaticPreviewPNG(images) {
  const pngs = images.filter((im) => im && typeof im.url === 'string' && im.mime === 'image/png');
  const order = ['/4x_static.png', '/3x_static.png', '/2x_static.png', '/1x_static.png'];
  for (const suf of order) {
    const im = pngs.find((p) => p.url.endsWith(suf));
    if (im) return im.url;
  }
  return selectStaticThumb(images);
}

async function answerInline(env, inlineQueryId, results, nextOffset = '') {
  const api = `https://api.telegram.org/bot${env.BOT_TOKEN}/answerInlineQuery`;
  const payload = {
    inline_query_id: inlineQueryId,
    results,
    cache_time: Number(env.CACHE_TIME || 1),
    is_personal: true,
    next_offset: nextOffset,
  };
  const r = await fetch(api, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch((e) => {
    console.log('tg fetch error', String(e));
  });
  try {
    if (r && !r.ok) {
      const t = await r.text();
      console.log('tg answerInlineQuery failed', r.status, t);
    } else if (r) {
      const t = await r.text();
      // Telegram returns {ok:true,...}; log count for visibility
      console.log('tg answered ok, len=', results.length, t);
    }
  } catch (_) {}
}

function jsonResponse(obj) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
