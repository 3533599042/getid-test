import crypto from 'node:crypto';
import { DEFAULT_ACTIVITY_KEYWORDS, extractPriceFromTexts } from './parser.js';

export const CHANNEL_FEED_PATH_RE =
  /\/(?:GetGuildFeeds|GetChannelTimelineFeeds|GetChannelFeeds|GetCategoryFeeds|GetHotFeeds|GetEssenceFeeds|GetGuildFeedList)(?:\?|$)/i;

export function isChannelFeedRequest({ host, method, path }) {
  const h = String(host || '').toLowerCase();
  const m = String(method || 'GET').toUpperCase();
  const p = String(path || '');
  return (h === 'pd.qq.com' || h.endsWith('.pd.qq.com')) && m === 'POST' && CHANNEL_FEED_PATH_RE.test(p);
}

export function bumpTimestampInPath(reqPath) {
  return String(reqPath || '').replace(/([?&]_t=)\d+/g, `$1${Date.now()}`);
}

const CURSOR_KEY_CANDIDATES = [
  'feedAttchInfo',
  'feed_attch_info',
  'attachInfo',
  'attach_info',
  'feedAttachInfo',
  'feed_attach_info',
];

const EXCLUDED_SHAPE_KEYS = new Set([...CURSOR_KEY_CANDIDATES, 'token']);

function createAbortError(message = 'Aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Extract deterministic shape key and cursor metadata from a QQ Channel feed POST request.
 */
export function extractFeedRequestMeta(reqPath, reqBody) {
  let reqJson;
  try {
    const rawStr = Buffer.isBuffer(reqBody) ? reqBody.toString('utf8') : String(reqBody || '');
    reqJson = JSON.parse(rawStr);
  } catch {
    return null;
  }
  if (!reqJson || typeof reqJson !== 'object' || Array.isArray(reqJson)) {
    return null;
  }

  const cursorKey = CURSOR_KEY_CANDIDATES.find((k) => k in reqJson) || '';
  const rawCursor = cursorKey ? reqJson[cursorKey] : '';
  const cursor = typeof rawCursor === 'string' ? rawCursor : '';

  const shapePayload = {};
  for (const key of Object.keys(reqJson).sort()) {
    if (!EXCLUDED_SHAPE_KEYS.has(key)) {
      shapePayload[key] = reqJson[key];
    }
  }
  const basePath = String(reqPath || '').split('?')[0];
  const shapeKey = `${basePath}|${JSON.stringify(shapePayload)}`;
  return { shapeKey, cursor, cursorKey, reqJson };
}

export function buildNextFeedRequestBody(rawReqBodyBuf, prevData, forceCursorKey = '') {
  const nextCursor = prevData?.feedAttchInfo;
  if (typeof nextCursor !== 'string' || !nextCursor) return null;

  let reqJson;
  try {
    const rawStr = Buffer.isBuffer(rawReqBodyBuf) ? rawReqBodyBuf.toString('utf8') : String(rawReqBodyBuf || '');
    reqJson = JSON.parse(rawStr);
  } catch {
    return null;
  }
  if (!reqJson || typeof reqJson !== 'object' || Array.isArray(reqJson)) return null;

  const existingKey = CURSOR_KEY_CANDIDATES.find((k) => k in reqJson);
  const snakeCaseScore = Object.keys(reqJson).filter((k) => k.includes('_')).length;
  const inferredKey = existingKey || (snakeCaseScore > 0 ? 'feed_attch_info' : 'feedAttchInfo');
  const cursorKey = forceCursorKey || inferredKey;
  const alternateKey = cursorKey === 'feedAttchInfo' ? 'feed_attch_info' : 'feedAttchInfo';

  const cloned = { ...reqJson, [cursorKey]: nextCursor };
  if (typeof prevData?.token === 'string' && prevData.token && 'token' in cloned) {
    cloned.token = prevData.token;
  }

  return {
    body: Buffer.from(JSON.stringify(cloned), 'utf8'),
    cursorKey,
    alternateKey,
  };
}

/**
 * Determine whether an intercepted HTTP response is a QQ Channel feed list JSON page.
 */
export function isChannelFeedResponse({ host, path, statusCode, contentType }) {
  const h = String(host || '').toLowerCase();
  const p = String(path || '');
  const ct = String(contentType || '').toLowerCase();
  return (
    (h === 'pd.qq.com' || h.endsWith('.pd.qq.com')) &&
    Number(statusCode) === 200 &&
    CHANNEL_FEED_PATH_RE.test(p) &&
    ct.includes('json')
  );
}

function collectFeedTexts(feed) {
  const cardTexts = [];
  const postTexts = [];
  let hasShortLink = false;
  let shareUrl = '';

  const captureUrl = (val) => {
    if (typeof val === 'string' && val.includes('m.q.qq.com/a/s/')) {
      hasShortLink = true;
      if (!shareUrl) shareUrl = val.trim();
    }
  };

  if (Array.isArray(feed?.urls)) {
    for (const u of feed.urls) {
      captureUrl(u?.url || u?.third_share_info?.redirect_url || '');
      const tsi = u?.third_share_info;
      if (tsi) {
        if (typeof tsi.abstract === 'string' && tsi.abstract.trim()) cardTexts.push(tsi.abstract.trim());
        if (typeof tsi.title === 'string' && tsi.title.trim()) cardTexts.push(tsi.title.trim());
      }
      if (typeof u?.displayText === 'string' && u.displayText.trim()) {
        cardTexts.push(u.displayText.trim());
      }
    }
  }

  const pushContentsArray = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item?.text_content?.text === 'string' && item.text_content.text.trim()) {
        postTexts.push(item.text_content.text.trim());
      }
      const tsi = item?.url_content?.third_share_info;
      if (tsi) {
        if (typeof tsi.abstract === 'string' && tsi.abstract.trim()) cardTexts.push(tsi.abstract.trim());
        if (typeof tsi.title === 'string' && tsi.title.trim()) cardTexts.push(tsi.title.trim());
        captureUrl(tsi.redirect_url);
      }
    }
  };

  pushContentsArray(feed?.title?.contents);
  pushContentsArray(feed?.contents?.contents);

  if (Array.isArray(feed?.content_with_style?.paragraphs)) {
    for (const para of feed.content_with_style.paragraphs) {
      if (!Array.isArray(para?.elems)) continue;
      for (const el of para.elems) {
        if (typeof el?.text?.text_content?.text === 'string' && el.text.text_content.text.trim()) {
          postTexts.push(el.text.text_content.text.trim());
        }
        const tsi = el?.url?.url_content?.third_share_info;
        if (tsi) {
          if (typeof tsi.abstract === 'string' && tsi.abstract.trim()) cardTexts.push(tsi.abstract.trim());
          if (typeof tsi.title === 'string' && tsi.title.trim()) cardTexts.push(tsi.title.trim());
          captureUrl(tsi.redirect_url);
        }
      }
    }
  }

  return { cardTexts, postTexts, hasShortLink, shareUrl };
}

/**
 * Extract declared sweet-potato price and activity flag from a single QQ Channel feed object.
 */
export function extractFeedPriceAndInfo(feed, rules = {}) {
  const { cardTexts, postTexts, hasShortLink, shareUrl } = collectFeedTexts(feed);
  const { price, priceSource } = extractPriceFromTexts({
    cardTexts,
    postText: postTexts.join(' '),
    customRegex: rules.customPriceRegex || '',
  });
  const kwList = String(rules.activityKeywords || DEFAULT_ACTIVITY_KEYWORDS.join('|'))
    .split(/[|｜,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const joined = [...cardTexts, ...postTexts].join(' ');
  const activityMatched = hasShortLink || kwList.some((kw) => joined.includes(kw));
  const authorName = String(feed?.poster?.nick || feed?.poster?.nickname || '').trim();
  return { price, priceSource, hasShortLink, activityMatched, authorName, shareUrl };
}

function prependPrefixOnce(text, prefix) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trimStart();
  if (trimmed.startsWith('【🔥') || trimmed.startsWith('【连扫') || trimmed.startsWith('【已满')) {
    return text;
  }
  return `${prefix} ${text}`.trim();
}

export function computeFeedCardTag(feed, shareUrl = '') {
  const urlMatch = String(shareUrl || '').match(/\/a\/s\/([A-Za-z0-9_-]+)/i);
  if (urlMatch && urlMatch[1].length >= 4) {
    return urlMatch[1].slice(-4).toLowerCase();
  }
  const seed = String(feed?.id || JSON.stringify(feed?.urls || ''));
  return crypto.createHash('sha1').update(seed).digest('hex').slice(0, 4);
}

function prefixFeedDisplayTitle(feed, prefix, cardTag = '') {
  if (!feed || typeof feed !== 'object') return feed;
  const cardPrefix = cardTag ? `${prefix} #${cardTag}` : prefix;

  if (Array.isArray(feed.title?.contents)) {
    for (const c of feed.title.contents) {
      if (typeof c?.text_content?.text === 'string' && c.text_content.text.trim()) {
        c.text_content.text = prependPrefixOnce(c.text_content.text, prefix);
        break;
      }
    }
  }

  if (Array.isArray(feed.urls)) {
    for (const u of feed.urls) {
      if (u?.third_share_info && typeof u.third_share_info.title === 'string') {
        u.third_share_info.title = prependPrefixOnce(u.third_share_info.title, cardPrefix);
      }
    }
  }

  if (Array.isArray(feed.contents?.contents)) {
    for (const c of feed.contents.contents) {
      if (c?.url_content?.third_share_info && typeof c.url_content.third_share_info.title === 'string') {
        c.url_content.third_share_info.title = prependPrefixOnce(c.url_content.third_share_info.title, cardPrefix);
      }
    }
  }

  if (Array.isArray(feed.content_with_style?.paragraphs)) {
    for (const para of feed.content_with_style.paragraphs) {
      if (!Array.isArray(para?.elems)) continue;
      for (const el of para.elems) {
        const tsi = el?.url?.url_content?.third_share_info;
        if (tsi && typeof tsi.title === 'string') {
          tsi.title = prependPrefixOnce(tsi.title, cardPrefix);
        }
      }
    }
  }

  return feed;
}

export function evaluateFeedHostStatus(info, settings = {}, getHostStatus = null) {
  const basePrefix = `【🔥${info.price}币】`;
  if (typeof getHostStatus !== 'function') {
    return { skip: false, prefix: basePrefix, known: null };
  }
  const known = getHostStatus({
    authorName: info.authorName || '',
    price: info.price ?? null,
    shareUrl: info.shareUrl || '',
  });
  if (!known || known.remainingQuota === null || known.remainingQuota === undefined) {
    return { skip: false, prefix: basePrefix, known: null };
  }
  const displayPrice = known.price ?? info.price;
  if (known.remainingQuota <= 0) {
    if (settings?.channelFeedHideSoldOut !== false) {
      return { skip: true, prefix: '', known };
    }
    return { skip: false, prefix: `【已满·${displayPrice}币】`, known };
  }
  return { skip: false, prefix: `【🔥${displayPrice}币·余${known.remainingQuota}】`, known };
}

/**
 * Optionally filter and tag QQ Channel GetGuildFeeds JSON response items for local display.
 * Drops all below-threshold posts while preserving pagination metadata (`feedAttchInfo`, `isFinish`, etc.).
 */
export function filterChannelFeedJson(decodedBuf, settings = {}, options = {}) {
  if (!settings?.channelFeedFilterEnabled) return null;
  const minPrice = Number(settings?.channelFeedMinPrice);
  if (!Number.isFinite(minPrice) || minPrice <= 0) return null;

  let json;
  try {
    json = JSON.parse(decodedBuf.toString('utf8'));
  } catch {
    return null;
  }

  const vecFeed = json?.data?.vecFeed;
  if (!Array.isArray(vecFeed) || vecFeed.length === 0) return null;

  const originalCount = vecFeed.length;
  const rules = {
    customPriceRegex: settings.customPriceRegex || '',
    activityKeywords: settings.activityKeywords || '',
  };
  const getHostStatus = typeof options?.getHostStatus === 'function' ? options.getHostStatus : null;

  let soldOutSkipped = 0;
  const evaluated = vecFeed.map((feed, index) => {
    const info = extractFeedPriceAndInfo(feed, rules);
    return { feed, index, ...info };
  });

  const matched = evaluated
    .filter((item) => item.price !== null && item.price >= minPrice && item.activityMatched)
    .map((item) => {
      const hostEval = evaluateFeedHostStatus(item, settings, getHostStatus);
      if (hostEval.skip) {
        soldOutSkipped += 1;
        return null;
      }
      const isSoldOut = Boolean(hostEval.known && hostEval.known.remainingQuota <= 0);
      return { ...item, prefix: hostEval.prefix, isSoldOut };
    })
    .filter(Boolean)
    .sort((a, b) => (b.price - a.price) || (a.index - b.index));

  json.data.vecFeed = matched.map((item) =>
    prefixFeedDisplayTitle(
      item.feed,
      item.prefix,
      item.isSoldOut ? '' : computeFeedCardTag(item.feed, item.shareUrl),
    ),
  );

  return {
    buffer: Buffer.from(JSON.stringify(json), 'utf8'),
    originalCount,
    keptCount: json.data.vecFeed.length,
    matchedCount: matched.length,
    soldOutSkipped,
  };
}

/**
 * Proxy-side automatic pagination for `GetGuildFeeds` when high-price channel filtering is active.
 * Follows `data.feedAttchInfo` across up to `maxExtraPages` pages so empty low-price pages don't stall QQ Channel scrolling.
 */
export async function filterAndAutoPageChannelFeeds({
  reqPath,
  reqHeaders,
  reqBody,
  settings = {},
  fetchUpstream,
  onRawPage = () => {},
  getHostStatus = null,
  targetMatches = 5,
  maxExtraPages = 8,
  maxScanDurationMs = 9000,
  pacingMs = 0,
  signal = null,
  preserveRawCollected = false,
}) {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const startedAt = Date.now();
  const page1 = await fetchUpstream({ path: reqPath, headers: reqHeaders, body: reqBody, signal });
  if (signal?.aborted) {
    throw createAbortError();
  }
  const ct1 = String(page1?.headers?.['content-type'] || '').toLowerCase();
  if (!page1 || page1.statusCode !== 200 || !ct1.includes('json')) {
    return { passthrough: true, response: page1 };
  }

  onRawPage({
    path: reqPath,
    statusCode: page1.statusCode,
    headers: page1.headers,
    decodedBuf: page1.decodedBuf,
  });

  let firstJson;
  try {
    firstJson = JSON.parse(page1.decodedBuf.toString('utf8'));
  } catch {
    return { passthrough: true, response: page1 };
  }

  if (!Array.isArray(firstJson?.data?.vecFeed)) {
    return { passthrough: true, response: page1 };
  }

  const minPrice = Number(settings?.channelFeedMinPrice);
  if (!settings?.channelFeedFilterEnabled || !Number.isFinite(minPrice) || minPrice <= 0 || firstJson.data.vecFeed.length === 0) {
    return {
      passthrough: true,
      response: page1,
      feedLoadSuccess: true,
      isFinish: Boolean(firstJson.data.isFinish),
    };
  }

  const rules = {
    customPriceRegex: settings.customPriceRegex || '',
    activityKeywords: settings.activityKeywords || '',
  };

  const seenFeedIds = new Set();
  const matchedIds = new Set();
  const collected = [];
  const rawCollected = [];
  let pagesScanned = 1;
  let extraPages = 0;
  let totalFeedsSeen = 0;
  let soldOutSkipped = 0;
  let bestAvailableOverall = null;
  let bestOverall = null;
  let latestData = firstJson.data;
  let prevCursor = '';
  let forcedCursorKey = '';
  let triedAlternateCursor = false;

  const cloneFeedSafe = (feed) => JSON.parse(JSON.stringify(feed));

  const ingestPage = (pageData) => {
    const feeds = Array.isArray(pageData?.vecFeed) ? pageData.vecFeed : [];
    totalFeedsSeen += feeds.length;
    for (const feed of feeds) {
      if (feed?.id) seenFeedIds.add(String(feed.id));
      const info = extractFeedPriceAndInfo(feed, rules);
      const hostEval = evaluateFeedHostStatus(info, settings, getHostStatus);
      const isSoldOut = hostEval.known && hostEval.known.remainingQuota <= 0;

      if (!bestOverall || (info.price ?? -1) > (bestOverall.price ?? -1)) {
        bestOverall = {
          feed: preserveRawCollected ? cloneFeedSafe(feed) : feed,
          price: info.price,
        };
      }
      if (!isSoldOut && (!bestAvailableOverall || (info.price ?? -1) > (bestAvailableOverall.price ?? -1))) {
        bestAvailableOverall = {
          feed: preserveRawCollected ? cloneFeedSafe(feed) : feed,
          price: info.price,
        };
      }

      if (info.price !== null && info.price >= minPrice && info.activityMatched) {
        if (hostEval.skip) {
          soldOutSkipped += 1;
          continue;
        }
        const fid = feed?.id ? String(feed.id) : '';
        if (!fid || !matchedIds.has(fid)) {
          if (fid) matchedIds.add(fid);
          const rawFeedClone = preserveRawCollected ? cloneFeedSafe(feed) : null;
          const cardTag = isSoldOut ? '' : computeFeedCardTag(feed, info.shareUrl);
          collected.push(prefixFeedDisplayTitle(feed, hostEval.prefix, cardTag));
          if (preserveRawCollected) {
            rawCollected.push({ rawFeed: rawFeedClone, info });
          }
        }
      }
    }
  };

  ingestPage(firstJson.data);

  while (
    !signal?.aborted &&
    collected.length < targetMatches &&
    extraPages < maxExtraPages &&
    Date.now() - startedAt < maxScanDurationMs &&
    !latestData?.isFinish &&
    typeof latestData?.feedAttchInfo === 'string' &&
    latestData.feedAttchInfo.length > 0 &&
    latestData.feedAttchInfo !== prevCursor
  ) {
    if (pacingMs > 0) {
      await abortableSleep(pacingMs, signal);
    }

    const nextReq = buildNextFeedRequestBody(reqBody, latestData, forcedCursorKey);
    if (!nextReq) break;

    const nextHeaders = {};
    for (const [k, v] of Object.entries(reqHeaders || {})) {
      const lk = k.toLowerCase();
      if (lk === 'content-length' || lk === 'transfer-encoding') continue;
      nextHeaders[k] = v;
    }
    nextHeaders['content-length'] = String(nextReq.body.length);

    const nextPath = bumpTimestampInPath(reqPath);
    let nextRes;
    try {
      nextRes = await fetchUpstream({ path: nextPath, headers: nextHeaders, body: nextReq.body, signal });
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw createAbortError();
      }
      break;
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    const nextCt = String(nextRes?.headers?.['content-type'] || '').toLowerCase();
    if (!nextRes || nextRes.statusCode !== 200 || !nextCt.includes('json')) {
      break;
    }

    let nextJson;
    try {
      nextJson = JSON.parse(nextRes.decodedBuf.toString('utf8'));
    } catch {
      break;
    }

    const nextFeeds = nextJson?.data?.vecFeed;
    if (!Array.isArray(nextFeeds) || nextFeeds.length === 0) {
      break;
    }

    const ids = nextFeeds.map((f) => (f?.id ? String(f.id) : '')).filter(Boolean);
    const isDuplicate = ids.length > 0 && ids.every((id) => seenFeedIds.has(id));
    if (isDuplicate) {
      if (!triedAlternateCursor) {
        triedAlternateCursor = true;
        forcedCursorKey = nextReq.alternateKey;
        continue;
      }
      break;
    }

    triedAlternateCursor = false;
    onRawPage({
      path: nextPath,
      statusCode: nextRes.statusCode,
      headers: nextRes.headers,
      decodedBuf: nextRes.decodedBuf,
    });

    ingestPage(nextJson.data);
    prevCursor = latestData.feedAttchInfo;
    latestData = nextJson.data;
    pagesScanned += 1;
    extraPages += 1;
  }

  if (signal?.aborted) {
    throw createAbortError();
  }

  const templateJson = preserveRawCollected
    ? {
        ...firstJson,
        data: {
          ...firstJson.data,
          vecFeed: [],
        },
      }
    : null;

  const outJson = {
    ...firstJson,
    data: {
      ...firstJson.data,
      feedAttchInfo: latestData.feedAttchInfo,
      isFinish: latestData.isFinish,
    },
  };
  if (latestData.token !== undefined) {
    outJson.data.token = latestData.token;
  }

  const anchor = bestAvailableOverall || bestOverall;
  const cleanAnchor =
    preserveRawCollected && anchor ? { feed: cloneFeedSafe(anchor.feed), price: anchor.price } : null;

  if (collected.length > 0) {
    outJson.data.vecFeed = collected;
  } else if (!latestData.isFinish && anchor) {
    const fallback = cloneFeedSafe(anchor.feed);
    const bestLabel = anchor.price !== null ? `${anchor.price}币` : '未知';
    const skippedNote = soldOutSkipped > 0 ? `·已藏${soldOutSkipped}满` : '';
    prefixFeedDisplayTitle(
      fallback,
      `【连扫${pagesScanned}页(${totalFeedsSeen}帖)无≥${minPrice}币${skippedNote} · 最高${bestLabel} · 继续下滑】`,
    );
    outJson.data.vecFeed = [fallback];
  } else {
    outJson.data.vecFeed = [];
  }

  return {
    passthrough: false,
    feedLoadSuccess: true,
    statusCode: 200,
    headers: page1.headers,
    buffer: Buffer.from(JSON.stringify(outJson), 'utf8'),
    endCursor: typeof latestData.feedAttchInfo === 'string' ? latestData.feedAttchInfo : '',
    isFinish: Boolean(latestData.isFinish),
    token: latestData.token,
    cursorKey: forcedCursorKey || '',
    ...(preserveRawCollected
      ? {
          rawCollected,
          anchor: cleanAnchor,
          templateJson,
        }
      : {}),
    stats: {
      originalCount: totalFeedsSeen,
      keptCount: outJson.data.vecFeed.length,
      matchedCount: collected.length,
      soldOutSkipped,
      pagesScanned,
    },
  };
}

/**
 * Background pre-fetcher for upcoming QQ Channel `GetGuildFeeds` batches.
 * Keeps raw short links flowing immediately while QQ Channel pauses between scrolls,
 * and re-evaluates sold-out status live when QQ Channel requests the prefetched cursor.
 */
export class ChannelFeedPrefetcher {
  constructor({ maxEntries = 4, ttlMs = 120_000 } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.entries = new Map();
  }

  cancel(shapeKey) {
    const entry = this.entries.get(shapeKey);
    if (!entry) return;
    this.entries.delete(shapeKey);
    try {
      entry.abortController.abort();
    } catch {
      // ignore
    }
  }

  cancelAll() {
    for (const entry of this.entries.values()) {
      try {
        entry.abortController.abort();
      } catch {
        // ignore
      }
    }
    this.entries.clear();
  }

  async consumeIfMatched({ reqPath, reqBody, settings = {}, getHostStatus = null }) {
    const meta = extractFeedRequestMeta(reqPath, reqBody);
    if (!meta) return null;
    if (!meta.cursor) {
      this.cancel(meta.shapeKey);
      return null;
    }

    const entry = this.entries.get(meta.shapeKey);
    if (!entry) return null;

    const minPrice = Number(settings?.channelFeedMinPrice);
    const hideSoldOut = settings?.channelFeedHideSoldOut !== false;
    const expired = Date.now() - entry.createdAt > this.ttlMs;
    if (
      expired ||
      entry.expectedCursor !== meta.cursor ||
      entry.minPrice !== minPrice ||
      entry.hideSoldOut !== hideSoldOut
    ) {
      this.cancel(meta.shapeKey);
      return null;
    }

    this.entries.delete(meta.shapeKey);
    const data = await entry.promise;
    if (!data?.ok) return null;

    const kept = [];
    let extraSoldOutSkipped = 0;
    for (const item of data.rawCollected || []) {
      const hostEval = evaluateFeedHostStatus(item.info, settings, getHostStatus);
      if (hostEval.skip) {
        extraSoldOutSkipped += 1;
        continue;
      }
      const isSoldOut = Boolean(hostEval.known && hostEval.known.remainingQuota <= 0);
      const clone = JSON.parse(JSON.stringify(item.rawFeed));
      const cardTag = isSoldOut ? '' : computeFeedCardTag(clone, item.info.shareUrl);
      kept.push(prefixFeedDisplayTitle(clone, hostEval.prefix, cardTag));
    }

    const outJson = {
      ...data.templateJson,
      data: {
        ...data.templateJson.data,
        feedAttchInfo: data.endCursor,
        isFinish: data.isFinish,
      },
    };
    if (data.token !== undefined) {
      outJson.data.token = data.token;
    }

    const totalSoldOutSkipped = (data.stats?.soldOutSkipped || 0) + extraSoldOutSkipped;
    if (kept.length > 0) {
      outJson.data.vecFeed = kept;
    } else if (!data.isFinish && data.anchor) {
      const fallback = JSON.parse(JSON.stringify(data.anchor.feed));
      const bestLabel = data.anchor.price !== null ? `${data.anchor.price}币` : '未知';
      const skippedNote = totalSoldOutSkipped > 0 ? `·已藏${totalSoldOutSkipped}满` : '';
      prefixFeedDisplayTitle(
        fallback,
        `【连扫${data.stats?.pagesScanned || 1}页(${data.stats?.originalCount || 0}帖)无≥${minPrice}币${skippedNote} · 最高${bestLabel} · 继续下滑】`,
      );
      outJson.data.vecFeed = [fallback];
    } else {
      outJson.data.vecFeed = [];
    }

    return {
      passthrough: false,
      feedLoadSuccess: true,
      statusCode: 200,
      headers: data.headers,
      buffer: Buffer.from(JSON.stringify(outJson), 'utf8'),
      endCursor: data.endCursor,
      isFinish: data.isFinish,
      token: data.token,
      cursorKey: data.cursorKey || '',
      stats: {
        ...data.stats,
        keptCount: outJson.data.vecFeed.length,
        matchedCount: kept.length,
        soldOutSkipped: totalSoldOutSkipped,
        fromPrefetch: true,
      },
    };
  }

  schedulePrefetch({
    reqPath,
    reqHeaders,
    reqBody,
    startCursor,
    startToken = undefined,
    forceCursorKey = '',
    settings = {},
    fetchUpstream,
    onRawPage = () => {},
    onStats = null,
    getHostStatus = null,
    targetMatches = 12,
    maxExtraPages = 16,
    maxScanDurationMs = 15000,
    pacingMs = 150,
  }) {
    if (!startCursor || !settings?.channelFeedFilterEnabled) return null;
    const minPrice = Number(settings?.channelFeedMinPrice);
    if (!Number.isFinite(minPrice) || minPrice <= 0) return null;

    const meta = extractFeedRequestMeta(reqPath, reqBody);
    if (!meta) return null;

    this.cancel(meta.shapeKey);

    const firstNextReq = buildNextFeedRequestBody(
      reqBody,
      { feedAttchInfo: startCursor, token: startToken },
      forceCursorKey,
    );
    if (!firstNextReq) return null;

    const nextHeaders = {};
    for (const [k, v] of Object.entries(reqHeaders || {})) {
      const lk = k.toLowerCase();
      if (lk === 'content-length' || lk === 'transfer-encoding') continue;
      nextHeaders[k] = v;
    }
    nextHeaders['content-length'] = String(firstNextReq.body.length);

    const ac = new AbortController();
    const promise = (async () => {
      try {
        const res = await filterAndAutoPageChannelFeeds({
          reqPath: bumpTimestampInPath(reqPath),
          reqHeaders: nextHeaders,
          reqBody: firstNextReq.body,
          settings,
          fetchUpstream,
          onRawPage,
          getHostStatus,
          targetMatches,
          maxExtraPages,
          maxScanDurationMs,
          pacingMs,
          signal: ac.signal,
          preserveRawCollected: true,
        });
        if (!res || res.passthrough || ac.signal.aborted) {
          return null;
        }
        onStats?.(res.stats);
        return {
          ok: true,
          rawCollected: res.rawCollected || [],
          anchor: res.anchor || null,
          templateJson: res.templateJson,
          endCursor: res.endCursor || '',
          isFinish: Boolean(res.isFinish),
          token: res.token,
          headers: res.headers,
          stats: res.stats,
          cursorKey: res.cursorKey || forceCursorKey || '',
        };
      } catch {
        return null;
      }
    })();

    const entry = {
      shapeKey: meta.shapeKey,
      expectedCursor: startCursor,
      minPrice,
      hideSoldOut: settings?.channelFeedHideSoldOut !== false,
      createdAt: Date.now(),
      abortController: ac,
      promise,
    };
    this.entries.set(meta.shapeKey, entry);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === meta.shapeKey) break;
      this.cancel(oldestKey);
    }
    return entry;
  }
}
