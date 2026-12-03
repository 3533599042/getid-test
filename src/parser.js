import crypto from 'node:crypto';
import { carvePrintableChunks, collectProtobufStringsAndInts, decodeProtobuf } from './protobuf.js';

export const DEFAULT_ACTIVITY_KEYWORDS = ['蜜薯', '薯来宝', '福气币', '以薯换福'];

export const DEFAULT_PRICE_PATTERNS = [
  /(?:今日蜜薯价格|蜜薯价格|今日收购价|活动收购价|收购价|今日价格|今日售价|报价|价格|卖价)\s*[:：为是]?\s*(\d{2,5})\s*(?:枚|个|福气币|币)?/,
  /(\d{2,5})\s*(?:枚\s*)?福气币/,
];

export const FALLBACK_POST_PRICE_PATTERNS = [
  /(?:^|[\s，,。！!~～])(\d{3,4})\s*(?:快来|来|收|价|出|卖|福气|币|找我|进|蹲|冲)/,
  /(?:收购|收|价格|报价)\s*[:：]?\s*(\d{3,4})(?:$|[\s，,。！!])/,
  /^\s*(\d{3,4})\s*$/,
];

const GID_KEYS = new Set([
  'gid',
  'host_gid',
  'hostgid',
  'share_gid',
  'sharegid',
  'owner_gid',
  'target_gid',
  'farm_gid',
  'from_gid',
  'inviter_gid',
  'master_gid',
  'uid',
]);

const TOKEN_KEYS = new Set(['ark_token', 'arktoken', 'share_token', 'sharetoken', 'token']);
const BIZ_PARAM_KEYS = new Set(['ark_biz_param', 'arkbizparam', 'biz_param', 'bizparam']);
const ACTIVITY_ID_KEYS = new Set(['activity_id', 'activityid', 'act_id', 'actid']);
const SHARE_KEY_KEYS = new Set(['share_key', 'sharekey']);
const APP_ID_KEYS = new Set(['appid', 'app_id', 'mini_appid', 'miniappid']);
const PRICE_JSON_KEYS = new Set([
  'price',
  'buy_price',
  'sell_price',
  'potato_price',
  'sweet_potato_price',
  'acquire_price',
  'unit_price',
]);

const URL_CONTAINERS = [
  'qqdocurl',
  'redirect_url',
  'jumpurl',
  'jump_url',
  'url',
  'share_url',
  'shareurl',
  'link',
  'href',
  'target_url',
  'targeturl',
  'miniapp_url',
  'scheme',
];

const NESTED_PARAM_KEYS = new Set([
  'path',
  'url',
  'qqdocurl',
  'jumpurl',
  'jump_url',
  's',
  'extra',
  'query',
  'param',
  'params',
  'data',
  'miniapp_path',
  'page',
  'entry',
]);

function safeDecodeURIComponent(value, rounds = 3) {
  let current = String(value ?? '');
  for (let i = 0; i < rounds; i += 1) {
    if (!current.includes('%')) break;
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function normalizeNumericId(val) {
  if (val === null || val === undefined) return '';
  const s = String(val).trim();
  if (/^\d{4,20}$/.test(s)) return s;
  return '';
}

function looksLikeToken(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  return /^[A-Za-z0-9_.\-+/=]{6,256}$/.test(s) && !/^\d+$/.test(s) && !s.startsWith('http');
}

function tryJsonParse(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!(trimmed.startsWith('{') && trimmed.endsWith('}')) && !(trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseQueryStringLoose(qs) {
  const out = {};
  const cleaned = String(qs || '').replace(/^\?/, '');
  for (const part of cleaned.split('&')) {
    if (!part) continue;
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = safeDecodeURIComponent(part.slice(0, idx)).trim();
    const v = safeDecodeURIComponent(part.slice(idx + 1)).trim();
    if (k) out[k] = v;
  }
  return out;
}

function decodeBase64Flexible(str) {
  const cleaned = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+=*$/.test(cleaned) || cleaned.length < 4) {
    return null;
  }
  const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + '='.repeat(4 - (cleaned.length % 4));
  const buf = Buffer.from(padded, 'base64');
  if (buf.length === 0) return null;
  // Ensure round-trip base64 sanity when unpadded
  return buf;
}

function decodeHexFlexible(str) {
  const cleaned = String(str || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{8,}$/.test(cleaned) || cleaned.length % 2 !== 0) {
    return null;
  }
  return Buffer.from(cleaned, 'hex');
}

/**
 * Decode `ark_biz_param` from Base64 / Base64URL / Hex / JSON / URL-encoded KV / Protobuf.
 */
export function decodeArkBizParam(rawValue) {
  const result = {
    ark_token: '',
    activity_id: '',
    host_gid: '',
    share_key: '',
    rawBase64: '',
    decodedFormat: '',
    rawObj: null,
  };
  if (rawValue === null || rawValue === undefined) return result;

  let rawStr = typeof rawValue === 'string' ? rawValue.trim() : '';
  let buf = Buffer.isBuffer(rawValue) ? rawValue : null;

  if (!buf) {
    rawStr = safeDecodeURIComponent(rawStr).trim();
    if (!rawStr) return result;

    const directJson = tryJsonParse(rawStr);
    if (directJson && typeof directJson === 'object') {
      result.decodedFormat = 'json';
      result.rawObj = directJson;
      applyKvObject(directJson, result);
      return result;
    }

    if (rawStr.includes('=') && rawStr.includes('&')) {
      const kv = parseQueryStringLoose(rawStr);
      if (Object.keys(kv).length > 0) {
        result.decodedFormat = 'querystring';
        result.rawObj = kv;
        applyKvObject(kv, result);
        return result;
      }
    }

    const hexBuf = decodeHexFlexible(rawStr);
    if (hexBuf) {
      buf = hexBuf;
      result.rawBase64 = hexBuf.toString('base64');
    } else {
      const b64Buf = decodeBase64Flexible(rawStr);
      if (b64Buf) {
        buf = b64Buf;
        result.rawBase64 = rawStr;
      }
    }
  } else {
    result.rawBase64 = buf.toString('base64');
  }

  if (!buf) return result;

  // Try UTF-8 JSON or querystring inside decoded bytes
  const asText = buf.toString('utf8').trim();
  if (!asText.includes('\uFFFD')) {
    const innerJson = tryJsonParse(asText);
    if (innerJson && typeof innerJson === 'object') {
      result.decodedFormat = 'base64_json';
      result.rawObj = innerJson;
      applyKvObject(innerJson, result);
      return result;
    }
    if (asText.includes('=') && /^[A-Za-z0-9_=&%.\-:]+$/.test(asText)) {
      const kv = parseQueryStringLoose(asText);
      if (Object.keys(kv).length > 0) {
        result.decodedFormat = 'base64_querystring';
        result.rawObj = kv;
        applyKvObject(kv, result);
        return result;
      }
    }
  }

  // Try Protobuf decoding (ShareRewardArkClickParam / ShareRewardArk)
  const decoded = decodeProtobuf(buf);
  if (decoded && decoded.fields.length > 0) {
    result.decodedFormat = 'protobuf';
    const flat = collectProtobufStringsAndInts(decoded);

    // Check 3-field Sweet Potato ark_biz_param (f1=activity_id, f2=gid, f3=ark_token UUID)
    // and 2-field ShareRewardArkClickParam (f1=activity_id, f2=ark_token)
    const f1 = decoded.fields.find((f) => f.field === 1 && f.wireType === 0);
    const f2Var = decoded.fields.find((f) => f.field === 2 && f.wireType === 0);
    const f3Str = decoded.fields.find((f) => f.field === 3 && typeof f.text === 'string');
    const f2 = decoded.fields.find((f) => f.field === 2 && typeof f.text === 'string');
    const f5 = decoded.fields.find((f) => f.field === 5 && Buffer.isBuffer(f.value));

    if (f1 && f2Var && f3Str && looksLikeToken(f3Str.text)) {
      result.activity_id = f1.value.toString();
      result.host_gid = f2Var.value.toString();
      result.ark_token = f3Str.text.trim();
    } else if (f5 && f5.nested) {
      // Looks like ShareRewardArk: field 1 = host_gid, field 2 = share_key, field 5 = ark_biz_param
      if (f1) result.host_gid = f1.value.toString();
      if (f2) result.share_key = f2.text;
      const inner = decodeArkBizParam(f5.value);
      if (inner.ark_token) result.ark_token = inner.ark_token;
      if (inner.activity_id) result.activity_id = inner.activity_id;
    } else {
      if (f1) {
        const num = f1.value.toString();
        if (/^20\d{8}$/.test(num)) {
          result.activity_id = num;
        } else if (num.length >= 5) {
          result.host_gid = num;
        }
      }
      if (f2 && looksLikeToken(f2.text)) {
        result.ark_token = f2.text;
      }
    }

    // Generic heuristic fallback across all protobuf fields
    if (!result.ark_token) {
      for (const s of flat.strings) {
        if (looksLikeToken(s.text) && !s.text.startsWith('wx') && !s.text.startsWith('111')) {
          result.ark_token = s.text;
          break;
        }
      }
    }
    if (!result.activity_id) {
      for (const item of flat.ints) {
        if (/^20\d{8}$/.test(item.value)) {
          result.activity_id = item.value;
          break;
        }
      }
    }
    if (!result.host_gid) {
      for (const item of flat.ints) {
        if (item.value !== result.activity_id && item.value.length >= 6 && item.value.length <= 16) {
          result.host_gid = item.value;
          break;
        }
      }
    }
  }

  return result;
}

function applyKvObject(obj, target) {
  if (!obj || typeof obj !== 'object') return;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    const key = rawKey.toLowerCase();
    if (GID_KEYS.has(key) && !target.host_gid) {
      target.host_gid = normalizeNumericId(rawVal);
    } else if (TOKEN_KEYS.has(key) && !target.ark_token && looksLikeToken(String(rawVal))) {
      target.ark_token = String(rawVal).trim();
    } else if (ACTIVITY_ID_KEYS.has(key) && !target.activity_id) {
      target.activity_id = normalizeNumericId(rawVal);
    } else if (SHARE_KEY_KEYS.has(key) && !target.share_key && typeof rawVal === 'string') {
      target.share_key = rawVal.trim();
    }
  }
}

/**
 * Extract gid, ark_token, ark_biz_param, activity_id, share_key, app_id from a URL or miniapp path.
 */
export function extractFromUrl(urlStr) {
  const out = {
    gid: '',
    ark_token: '',
    ark_biz_param: '',
    activity_id: '',
    share_key: '',
    app_id: '',
    shortCode: '',
    shareUrl: '',
  };
  if (typeof urlStr !== 'string' || !urlStr.trim()) return out;
  const trimmed = urlStr.trim();
  out.shareUrl = trimmed;

  const shortMatch = trimmed.match(/https?:\/\/m\.q\.qq\.com\/a\/s\/([A-Za-z0-9_-]+)/i);
  if (shortMatch) {
    out.shortCode = shortMatch[1];
  }

  const queue = [trimmed];
  const visited = new Set();

  while (queue.length > 0 && visited.size < 24) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);

    const decoded = safeDecodeURIComponent(current, 3);
    if (decoded !== current && !visited.has(decoded)) {
      queue.push(decoded);
    }

    // Parse query portion if present
    const qIndex = current.indexOf('?');
    const queryStr = qIndex >= 0 ? current.slice(qIndex + 1).split('#')[0] : current.includes('=') ? current : '';
    if (queryStr) {
      const params = parseQueryStringLoose(queryStr);
      for (const [rawKey, rawVal] of Object.entries(params)) {
        const key = rawKey.toLowerCase();
        if (GID_KEYS.has(key) && !out.gid) {
          out.gid = normalizeNumericId(rawVal);
        } else if (TOKEN_KEYS.has(key) && !out.ark_token && looksLikeToken(rawVal)) {
          out.ark_token = rawVal;
        } else if (BIZ_PARAM_KEYS.has(key) && !out.ark_biz_param && rawVal) {
          out.ark_biz_param = rawVal;
        } else if (ACTIVITY_ID_KEYS.has(key) && !out.activity_id) {
          out.activity_id = normalizeNumericId(rawVal);
        } else if (SHARE_KEY_KEYS.has(key) && !out.share_key) {
          out.share_key = rawVal;
        } else if (APP_ID_KEYS.has(key) && !out.app_id) {
          out.app_id = rawVal;
        }

        if (NESTED_PARAM_KEYS.has(key) && rawVal && (rawVal.includes('?') || rawVal.includes('=') || rawVal.includes('%3D') || rawVal.includes('%26'))) {
          queue.push(rawVal);
        }

        // Handle JSON encoded inside a query value
        const maybeJson = tryJsonParse(safeDecodeURIComponent(rawVal));
        if (maybeJson && typeof maybeJson === 'object') {
          const nestedFields = extractFieldsFromFlatObject(maybeJson);
          mergeExtractedFields(out, nestedFields);
        }
      }
    }
  }

  if (out.ark_biz_param) {
    const biz = decodeArkBizParam(out.ark_biz_param);
    if (!out.ark_token && biz.ark_token) out.ark_token = biz.ark_token;
    if (!out.activity_id && biz.activity_id) out.activity_id = biz.activity_id;
    if (!out.gid && biz.host_gid) out.gid = biz.host_gid;
    if (!out.share_key && biz.share_key) out.share_key = biz.share_key;
  }

  return out;
}

function mergeExtractedFields(target, source) {
  for (const key of ['gid', 'ark_token', 'ark_biz_param', 'activity_id', 'share_key', 'app_id', 'shortCode', 'shareUrl']) {
    if (!target[key] && source[key]) {
      target[key] = source[key];
    }
  }
}

function extractFieldsFromFlatObject(obj) {
  const out = { gid: '', ark_token: '', ark_biz_param: '', activity_id: '', share_key: '', app_id: '', shortCode: '', shareUrl: '' };
  if (!obj || typeof obj !== 'object') return out;
  for (const [rawKey, val] of Object.entries(obj)) {
    const key = rawKey.toLowerCase();
    if (GID_KEYS.has(key) && !out.gid) out.gid = normalizeNumericId(val);
    else if (TOKEN_KEYS.has(key) && !out.ark_token && typeof val === 'string' && looksLikeToken(val)) out.ark_token = val.trim();
    else if (BIZ_PARAM_KEYS.has(key) && !out.ark_biz_param && typeof val === 'string') out.ark_biz_param = val.trim();
    else if (ACTIVITY_ID_KEYS.has(key) && !out.activity_id) out.activity_id = normalizeNumericId(val);
    else if (SHARE_KEY_KEYS.has(key) && !out.share_key && typeof val === 'string') out.share_key = val.trim();
    else if (APP_ID_KEYS.has(key) && !out.app_id && (typeof val === 'string' || typeof val === 'number')) out.app_id = String(val).trim();
    else if (URL_CONTAINERS.includes(key) && typeof val === 'string' && val.includes('://')) {
      const urlData = extractFromUrl(val);
      mergeExtractedFields(out, urlData);
    }
  }
  return out;
}

/**
 * Extract activity purchase price from card texts, numeric JSON fields, or enclosing post text.
 */
export function extractPriceFromTexts({ cardTexts = [], jsonPrice = null, postText = '', customRegex = '' } = {}) {
  const normalizedCardTexts = cardTexts.filter((t) => typeof t === 'string' && t.trim().length > 0);
  const cleanPostText = typeof postText === 'string' ? postText.trim() : '';

  if (customRegex && typeof customRegex === 'string' && customRegex.trim()) {
    try {
      const re = new RegExp(customRegex.trim());
      for (const text of [...normalizedCardTexts, cleanPostText]) {
        if (!text) continue;
        const m = text.match(re);
        if (m) {
          const val = Number(m[1] ?? m[0]);
          if (Number.isFinite(val) && val > 0 && val < 100000) {
            return { price: val, priceSource: 'custom_regex' };
          }
        }
      }
    } catch {
      // Ignore invalid user regex.
    }
  }

  for (const text of normalizedCardTexts) {
    for (const pattern of DEFAULT_PRICE_PATTERNS) {
      const m = text.match(pattern);
      if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val > 0 && val < 100000) {
          return { price: val, priceSource: 'card_desc' };
        }
      }
    }
  }

  if (jsonPrice !== null && jsonPrice !== undefined && jsonPrice !== '') {
    const val = Number(jsonPrice);
    if (Number.isFinite(val) && val > 0 && val < 100000) {
      return { price: val, priceSource: 'json_field' };
    }
  }

  if (cleanPostText) {
    for (const pattern of DEFAULT_PRICE_PATTERNS) {
      const m = cleanPostText.match(pattern);
      if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val > 0 && val < 100000) {
          return { price: val, priceSource: 'post_text' };
        }
      }
    }
    for (const pattern of FALLBACK_POST_PRICE_PATTERNS) {
      const m = cleanPostText.match(pattern);
      if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val >= 50 && val <= 9999) {
          return { price: val, priceSource: 'post_text' };
        }
      }
    }
  }

  return { price: null, priceSource: null };
}

function getActivityKeywords(rules = {}) {
  if (Array.isArray(rules.activityKeywords)) {
    return rules.activityKeywords.filter(Boolean);
  }
  if (typeof rules.activityKeywords === 'string' && rules.activityKeywords.trim()) {
    return rules.activityKeywords
      .split(/[|｜,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return DEFAULT_ACTIVITY_KEYWORDS;
}

function hasActivityKeyword(texts, keywords) {
  const joined = texts.filter(Boolean).join(' ');
  return keywords.some((kw) => joined.includes(kw));
}

function extractPostContextFromNode(obj, currentContext) {
  const next = { ...currentContext };
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return next;

  // Author name candidates
  if (typeof obj.nick === 'string' && obj.nick.trim()) next.authorName = obj.nick.trim();
  else if (typeof obj.nickname === 'string' && obj.nickname.trim()) next.authorName = obj.nickname.trim();
  else if (typeof obj.author_name === 'string' && obj.author_name.trim()) next.authorName = obj.author_name.trim();
  else if (typeof obj.poster === 'object' && obj.poster) {
    next.authorName = obj.poster.nick || obj.poster.nickname || obj.poster.name || next.authorName;
    if (obj.poster.id || obj.poster.tiny_id || obj.poster.uid) {
      next.authorId = String(obj.poster.id || obj.poster.tiny_id || obj.poster.uid);
    }
  } else if (typeof obj.author === 'object' && obj.author) {
    next.authorName = obj.author.nick || obj.author.nickname || obj.author.name || next.authorName;
    if (obj.author.id || obj.author.tiny_id || obj.author.uid) {
      next.authorId = String(obj.author.id || obj.author.tiny_id || obj.author.uid);
    }
  }

  // Feed / post ID & time
  if (obj.id && (obj.poster || obj.contents || obj.title || obj.vecFeed || obj.feed_type)) {
    next.feedId = String(obj.id);
  } else if (obj.feed_id) {
    next.feedId = String(obj.feed_id);
  }

  const timeCandidate = obj.create_time ?? obj.createTime ?? obj.publish_time ?? obj.publishTime;
  if (timeCandidate !== undefined && timeCandidate !== null && timeCandidate !== '') {
    const num = Number(timeCandidate);
    if (Number.isFinite(num) && num > 1_000_000_000) {
      next.postTime = num > 10_000_000_000 ? new Date(num).toISOString() : new Date(num * 1000).toISOString();
    } else if (typeof timeCandidate === 'string' && timeCandidate.trim()) {
      next.postTime = timeCandidate.trim();
    }
  }

  // Post text in QQ Channel feeds (string, array, { contents: [...] }, or content_with_style.paragraphs)
  if (typeof obj.channelInfo?.name === 'string' && obj.channelInfo.name.trim()) {
    next.channelName = obj.channelInfo.name.trim();
  }
  const textParts = [];
  if (typeof obj.post_text === 'string') textParts.push(obj.post_text);
  if (typeof obj.content === 'string' && !obj.content.trim().startsWith('{')) textParts.push(obj.content);
  if (obj.contents && Array.isArray(obj.contents)) {
    for (const c of obj.contents) {
      if (typeof c?.text_content?.text === 'string') textParts.push(c.text_content.text);
      else if (typeof c?.text === 'string') textParts.push(c.text);
    }
  } else if (obj.contents && typeof obj.contents === 'object' && Array.isArray(obj.contents.contents)) {
    for (const c of obj.contents.contents) {
      if (typeof c?.text_content?.text === 'string') textParts.push(c.text_content.text);
      else if (typeof c?.text === 'string') textParts.push(c.text);
    }
  }
  if (obj.content_with_style && Array.isArray(obj.content_with_style.paragraphs)) {
    for (const para of obj.content_with_style.paragraphs) {
      if (!Array.isArray(para?.elems)) continue;
      for (const el of para.elems) {
        if (typeof el?.text?.text_content?.text === 'string') {
          textParts.push(el.text.text_content.text);
        }
      }
    }
  }
  if (obj.title && typeof obj.title === 'object' && Array.isArray(obj.title.contents)) {
    for (const c of obj.title.contents) {
      if (typeof c?.text_content?.text === 'string') textParts.push(c.text_content.text);
    }
  }
  if (obj.content && typeof obj.content === 'object' && Array.isArray(obj.content.contents)) {
    for (const c of obj.content.contents) {
      if (typeof c?.text_content?.text === 'string') textParts.push(c.text_content.text);
    }
  }
  const combinedText = textParts.map((s) => s.trim()).filter(Boolean).join(' ').trim();
  if (combinedText && (!next.postText || combinedText.length > next.postText.length)) {
    next.postText = combinedText;
  }

  return next;
}

function collectNodeSurfaceInfo(obj) {
  const urls = [];
  const cardTexts = [];
  let title = '';
  let desc = '';
  let prompt = '';
  let miniAppName = '';
  let jsonPrice = null;
  const direct = { gid: '', ark_token: '', ark_biz_param: '', activity_id: '', share_key: '', app_id: '', shortCode: '', shareUrl: '' };

  function inspectObj(node, depth, parentKey = '') {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) inspectObj(item, depth + 1, parentKey);
      return;
    }

    for (const [rawKey, val] of Object.entries(node)) {
      const key = rawKey.toLowerCase();
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (!trimmed) continue;
        if (GID_KEYS.has(key) && !direct.gid) direct.gid = normalizeNumericId(trimmed);
        else if (TOKEN_KEYS.has(key) && !direct.ark_token && looksLikeToken(trimmed)) direct.ark_token = trimmed;
        else if (BIZ_PARAM_KEYS.has(key) && !direct.ark_biz_param) direct.ark_biz_param = trimmed;
        else if (ACTIVITY_ID_KEYS.has(key) && !direct.activity_id) direct.activity_id = normalizeNumericId(trimmed);
        else if (SHARE_KEY_KEYS.has(key) && !direct.share_key) direct.share_key = trimmed;
        else if (APP_ID_KEYS.has(key) && !direct.app_id) direct.app_id = trimmed;
        else if (URL_CONTAINERS.includes(key) || trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('mqqapi://')) {
          if (!['icon', 'image_url', 'iconurl', 'picurl'].includes(key)) {
            urls.push(trimmed);
          }
        }

        if (key === 'title' && !title) title = trimmed;
        if ((key === 'abstract' || key === 'desc' || key === 'summary' || key === 'subtitle' || key === 'displaytext') && !desc) {
          desc = trimmed;
        }
        if (key === 'prompt' && !prompt) prompt = trimmed;
        if (parentKey === 'tail' && key === 'text' && !miniAppName) miniAppName = trimmed;
        if (['title', 'abstract', 'desc', 'prompt', 'summary', 'subtitle', 'displaytext', 'text'].includes(key)) {
          cardTexts.push(trimmed);
        }

        // Stringified JSON inside card object
        const parsedInner = tryJsonParse(trimmed);
        if (parsedInner && typeof parsedInner === 'object') {
          inspectObj(parsedInner, depth + 1, key);
        }
      } else if (typeof val === 'number') {
        if (GID_KEYS.has(key) && !direct.gid) direct.gid = normalizeNumericId(val);
        else if (ACTIVITY_ID_KEYS.has(key) && !direct.activity_id) direct.activity_id = normalizeNumericId(val);
        else if (APP_ID_KEYS.has(key) && !direct.app_id) direct.app_id = String(val);
        else if (PRICE_JSON_KEYS.has(key) && jsonPrice === null) jsonPrice = val;
      } else if (typeof val === 'object' && val !== null) {
        if (
          [
            'meta',
            'detail_1',
            'news',
            'miniapp',
            'ark',
            'ark_data',
            'third_platform',
            'share_reward_ark',
            'third_share_info',
            'url_content',
            'tail',
            'wx_mini_app_info',
            'card_content',
          ].includes(key)
        ) {
          inspectObj(val, depth + 1, key);
        }
      }
    }
  }

  inspectObj(obj, 0);

  for (const u of urls) {
    const extracted = extractFromUrl(u);
    mergeExtractedFields(direct, extracted);
  }
  if (direct.ark_biz_param) {
    const biz = decodeArkBizParam(direct.ark_biz_param);
    if (!direct.ark_token && biz.ark_token) direct.ark_token = biz.ark_token;
    if (!direct.activity_id && biz.activity_id) direct.activity_id = biz.activity_id;
    if (!direct.gid && biz.host_gid) direct.gid = biz.host_gid;
    if (!direct.share_key && biz.share_key) direct.share_key = biz.share_key;
  }

  return { direct, urls, cardTexts, title, desc, prompt, miniAppName, jsonPrice };
}

export function isBareShortLink(urlStr) {
  return /^https?:\/\/m\.q\.qq\.com\/a\/s\/[A-Za-z0-9_-]+\/?$/i.test(String(urlStr || '').trim());
}

export function isParameterizedShareUrl(urlStr) {
  const s = String(urlStr || '').trim();
  if (!s || isBareShortLink(s)) return false;
  const extracted = extractFromUrl(s);
  return Boolean(extracted.gid || extracted.ark_token || extracted.ark_biz_param);
}

/**
 * Returns true iff the record holds an importable credential accepted by the
 * upstream "好友铺子比价" importer (gid:ark_token, Base64/Hex ark_biz_param,
 * parameterized share URL, or credentialed Ark JSON — never bare m.q.qq.com/a/s/ short links).
 */
export function isExportableCredential(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.gid && record.ark_token) return true;
  if (record.ark_biz_param) return true;
  if (isParameterizedShareUrl(record.shareUrl)) return true;
  if (
    typeof record.rawCardJson === 'string' &&
    /(?:ark_token|ark_biz_param|host_gid)/i.test(record.rawCardJson)
  ) {
    return true;
  }
  return false;
}

export function unescapeCqValue(str) {
  return String(str ?? '')
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#38;/g, '&')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function isMiniAppShareUrl(urlStr) {
  return /^(?:https?:\/\/m\.q\.qq\.com\/a\/[sp]\/|mqqapi:\/\/microapp\/)/i.test(String(urlStr || '').trim());
}

function isLikelyShareCardNode(obj, surface, keywords) {
  const { direct, cardTexts, title, desc, prompt, miniAppName } = surface;
  const hasTokenOrBiz = Boolean(direct.ark_token || direct.ark_biz_param || direct.share_key);
  const hasGid = Boolean(direct.gid);
  if (hasTokenOrBiz && (hasGid || direct.shareUrl)) {
    return true;
  }
  if (obj.app && obj.meta && (direct.shareUrl || hasGid || hasTokenOrBiz)) {
    return true;
  }
  if ((obj.third_share_info || obj.url_content?.third_share_info) && direct.shareUrl) {
    return true;
  }
  if (isMiniAppShareUrl(direct.shareUrl) && (title || desc || prompt || miniAppName)) {
    return true;
  }
  if (hasGid && direct.shareUrl && hasActivityKeyword([...cardTexts, title, desc, prompt, direct.shareUrl], keywords)) {
    return true;
  }
  if (direct.shareUrl && (direct.shareUrl.includes('ark_token=') || direct.shareUrl.includes('ark_biz_param='))) {
    return true;
  }
  return false;
}

function buildRecord({
  direct,
  title = '',
  desc = '',
  prompt = '',
  miniAppName = '',
  cardTexts = [],
  jsonPrice = null,
  rawCardJson = '',
  context = {},
  meta = {},
  rules = {},
  sourceType = 'http_json',
}) {
  const keywords = getActivityKeywords(rules);
  const allTexts = [...cardTexts, title, desc, prompt, miniAppName, context.postText || ''];
  const { price, priceSource } = extractPriceFromTexts({
    cardTexts: [...cardTexts, desc, title, prompt],
    jsonPrice,
    postText: context.postText || '',
    customRegex: rules.customPriceRegex || '',
  });

  const activityMatched =
    hasActivityKeyword(allTexts, keywords) ||
    Boolean(direct.ark_biz_param || direct.ark_token) ||
    (direct.shareUrl || '').includes('nqf.qq.com') ||
    (direct.shareUrl || '').includes('wx5306c5978fdb76e4');

  const credentialKind =
    direct.gid && direct.ark_token
      ? 'gid_token'
      : direct.ark_biz_param
        ? 'biz_param'
        : isMiniAppShareUrl(direct.shareUrl)
          ? 'short_link'
          : direct.shareUrl
            ? 'share_url'
            : 'card_json';

  const idSeed = [direct.gid, direct.ark_token, direct.ark_biz_param, direct.shareUrl, rawCardJson].join('|');
  const id = crypto.createHash('sha1').update(idSeed).digest('hex').slice(0, 16);

  const record = {
    id,
    gid: direct.gid || '',
    ark_token: direct.ark_token || '',
    ark_biz_param: direct.ark_biz_param || '',
    activity_id: direct.activity_id || '',
    share_key: direct.share_key || '',
    app_id: direct.app_id || '',
    shortCode: direct.shortCode || '',
    credentialKind,
    credentialValid: false,
    miniAppName: miniAppName || '',
    channelName: context.channelName || '',
    groupId: context.groupId || '',
    price,
    priceSource,
    remainingQuota: null,
    hostLevel: null,
    title: title || '',
    desc: desc || prompt || title || '',
    authorName: context.authorName || '',
    authorId: context.authorId || '',
    postText: context.postText || '',
    postTime: context.postTime || '',
    feedId: context.feedId || '',
    shareUrl: direct.shareUrl || '',
    rawCardJson: rawCardJson || '',
    activityMatched,
    sourceHost: meta.host || '',
    sourcePath: meta.path || '',
    sourceType,
    capturedAt: meta.capturedAt || new Date().toISOString(),
  };
  record.credentialValid = isExportableCredential(record);
  return record;
}

function parseJsonTree(rootData, meta, rules) {
  const keywords = getActivityKeywords(rules);
  const records = [];
  const seenObjectRefs = new WeakSet();

  function walk(node, context, depth) {
    if (node === null || node === undefined || depth > 24) return;

    if (typeof node === 'string') {
      const parsed = tryJsonParse(node);
      if (parsed) {
        walk(parsed, context, depth + 1);
        return;
      }
      if (node.includes('ark_token=') || node.includes('ark_biz_param=') || node.includes('host_gid=')) {
        const urlData = extractFromUrl(node);
        if (urlData.gid || urlData.ark_token || urlData.ark_biz_param) {
          records.push(
            buildRecord({
              direct: urlData,
              context,
              meta,
              rules,
              sourceType: meta.sourceType || 'json_url',
            }),
          );
        }
      }
      return;
    }

    if (typeof node !== 'object') return;
    if (seenObjectRefs.has(node)) return;
    seenObjectRefs.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, context, depth + 1);
      }
      return;
    }

    const nextContext = extractPostContextFromNode(node, context);

    // Handle HAR format seamlessly
    if (node.log && Array.isArray(node.log.entries)) {
      for (const entry of node.log.entries) {
        const entryUrl = entry?.request?.url || '';
        const text = entry?.response?.content?.text;
        if (typeof text === 'string' && text.trim()) {
          let entryHost = meta.host || '';
          let entryPath = meta.path || '';
          try {
            const u = new URL(entryUrl);
            entryHost = u.hostname;
            entryPath = u.pathname + u.search;
          } catch {
            // ignore
          }
          const sub = parsePayload(text, { ...meta, host: entryHost, path: entryPath, sourceType: 'har_import' }, rules);
          records.push(...sub.records);
        }
      }
      return;
    }

    const surface = collectNodeSurfaceInfo(node);
    if (isLikelyShareCardNode(node, surface, keywords)) {
      const rawCardJson = JSON.stringify(node);
      records.push(
        buildRecord({
          direct: surface.direct,
          title: surface.title,
          desc: surface.desc,
          prompt: surface.prompt,
          miniAppName: surface.miniAppName,
          cardTexts: surface.cardTexts,
          jsonPrice: surface.jsonPrice,
          rawCardJson,
          context: nextContext,
          meta,
          rules,
          sourceType: meta.sourceType || 'http_json',
        }),
      );
      return;
    }

    // Recurse into children
    for (const val of Object.values(node)) {
      if (val && (typeof val === 'object' || typeof val === 'string')) {
        walk(val, nextContext, depth + 1);
      }
    }
  }

  walk(rootData, {}, 0);
  return records;
}

function parseLineOrientedText(text, meta, rules) {
  const records = [];
  const lines = text.split(/\r?\n/);
  let pendingCommentText = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      pendingCommentText = '';
      continue;
    }
    if (line.startsWith('#') || line.startsWith('//')) {
      pendingCommentText = `${pendingCommentText} ${line.replace(/^[#/]+\s*/, '')}`.trim();
      continue;
    }

    const context = pendingCommentText ? { postText: pendingCommentText } : {};
    pendingCommentText = '';

    // 0. Line contains CQ JSON card: [CQ:json,data=...]
    if (line.includes('[CQ:json,')) {
      const strippedText = line.replace(/\[CQ:[^\]]+\]/g, ' ').trim();
      const mergedContext = {
        ...context,
        postText: [context.postText, strippedText].filter(Boolean).join(' ').trim(),
      };
      const cqMatches = [...line.matchAll(/\[CQ:json,data=([^\]]+)\]/g)];
      for (const m of cqMatches) {
        const unescaped = unescapeCqValue(m[1]);
        const cqJson = tryJsonParse(unescaped);
        if (cqJson) {
          const sub = parseJsonTree(cqJson, { ...meta, sourceType: meta.sourceType || 'cq_json' }, rules);
          for (const r of sub) {
            if (!r.price && mergedContext.postText) {
              const p = extractPriceFromTexts({ postText: mergedContext.postText, customRegex: rules.customPriceRegex });
              if (p.price !== null) {
                r.price = p.price;
                r.priceSource = p.priceSource;
              }
            }
            if (!r.postText && mergedContext.postText) {
              r.postText = mergedContext.postText;
            }
            records.push(r);
          }
        }
      }
      if (cqMatches.length > 0) continue;
    }

    // 1. Line is JSON
    const maybeJson = tryJsonParse(line);
    if (maybeJson) {
      const sub = parseJsonTree(maybeJson, { ...meta, sourceType: meta.sourceType || 'manual_json' }, rules);
      for (const r of sub) {
        if (!r.price && context.postText) {
          const p = extractPriceFromTexts({ postText: context.postText, customRegex: rules.customPriceRegex });
          if (p.price !== null) {
            r.price = p.price;
            r.priceSource = p.priceSource;
          }
        }
        records.push(r);
      }
      continue;
    }

    // 2. Line is `gid:ark_token` or `gid\tark_token` or `gid ark_token`
    const pairMatch = line.match(/^(\d{4,20})\s*[:：\t\s]\s*([A-Za-z0-9_.\-+/=]{6,256})(?:\s+#\s*(.*))?$/);
    if (pairMatch) {
      const inlineComment = pairMatch[3] || '';
      records.push(
        buildRecord({
          direct: {
            gid: pairMatch[1],
            ark_token: pairMatch[2],
            ark_biz_param: '',
            activity_id: '',
            share_key: '',
            app_id: '',
            shareUrl: '',
          },
          context: { postText: `${context.postText || ''} ${inlineComment}`.trim() },
          meta,
          rules,
          sourceType: meta.sourceType || 'manual_gid_token',
        }),
      );
      continue;
    }

    // 3. Line is a URL
    if (line.includes('://') || line.includes('ark_token=') || line.includes('ark_biz_param=')) {
      const urlData = extractFromUrl(line);
      if (urlData.gid || urlData.ark_token || urlData.ark_biz_param) {
        records.push(
          buildRecord({
            direct: urlData,
            context,
            meta,
            rules,
            sourceType: meta.sourceType || 'manual_url',
          }),
        );
        continue;
      }
    }

    // 4. Line is raw Base64/Hex ark_biz_param
    if (/^(?:0x)?[A-Za-z0-9_+/=-]{8,}$/.test(line)) {
      const biz = decodeArkBizParam(line);
      if (biz.ark_token || biz.host_gid) {
        records.push(
          buildRecord({
            direct: {
              gid: biz.host_gid,
              ark_token: biz.ark_token,
              ark_biz_param: line,
              activity_id: biz.activity_id,
              share_key: biz.share_key,
              app_id: '',
              shareUrl: '',
            },
            context,
            meta,
            rules,
            sourceType: meta.sourceType || 'manual_biz_param',
          }),
        );
      }
    }
  }

  return records;
}

function parseBinaryOrMixedPayload(buf, meta, rules) {
  const records = [];
  const carved = carvePrintableChunks(buf);

  // 1. Parse any carved JSON objects and pair nearby text runs for context
  for (const item of carved.jsonObjects) {
    const nearbyTexts = carved.textRuns
      .filter((tr) => Math.abs(tr.offset - item.offset) <= 2048)
      .map((tr) => tr.text);
    const sub = parseJsonTree(item.data, { ...meta, sourceType: meta.sourceType || 'protobuf_json' }, rules);
    for (const r of sub) {
      if (r.price === null && nearbyTexts.length > 0) {
        const { price, priceSource } = extractPriceFromTexts({
          cardTexts: [r.desc, r.title, ...nearbyTexts],
          postText: nearbyTexts.join(' '),
          customRegex: rules.customPriceRegex,
        });
        if (price !== null) {
          r.price = price;
          r.priceSource = priceSource;
        }
      }
      if (!r.postText && nearbyTexts.length > 0) {
        r.postText = nearbyTexts.slice(0, 4).join(' | ').slice(0, 300);
      }
      records.push(r);
    }
  }

  // 2. Parse carved URLs that weren't already covered by JSON objects
  for (const urlItem of carved.urls) {
    const insideJson = carved.jsonObjects.some(
      (j) => urlItem.offset >= j.offset && urlItem.end <= j.end,
    );
    if (insideJson) continue;
    const urlData = extractFromUrl(urlItem.url);
    if (urlData.gid || urlData.ark_token || urlData.ark_biz_param) {
      const nearby = carved.textRuns
        .filter((tr) => Math.abs(tr.offset - urlItem.offset) <= 2048)
        .map((tr) => tr.text);
      const authorCandidate = nearby.find((t) => t.length >= 2 && t.length <= 24 && !t.includes('http') && !t.includes('蜜薯价格')) || '';
      const cardCandidate = nearby.find((t) => t.includes('蜜薯') || t.includes('福气币') || t.includes('薯来宝')) || '';
      records.push(
        buildRecord({
          direct: urlData,
          desc: cardCandidate,
          cardTexts: nearby,
          context: {
            authorName: authorCandidate,
            postText: nearby.join(' ').slice(0, 300),
          },
          meta,
          rules,
          sourceType: meta.sourceType || 'protobuf_url',
        }),
      );
    }
  }

  // 3. Direct protobuf decode fallback (e.g. raw ShareRewardArk / ShareRewardGetLogsRsp)
  if (records.length === 0) {
    const decoded = decodeProtobuf(buf);
    if (decoded) {
      const flat = collectProtobufStringsAndInts(decoded);
      const bizCandidate = flat.strings.find((s) => s.text.length >= 12 && /^[A-Za-z0-9_+/=-]+$/.test(s.text));
      const urlCandidate = flat.strings.find((s) => s.text.includes('ark_token=') || s.text.includes('ark_biz_param='));
      if (urlCandidate) {
        const urlData = extractFromUrl(urlCandidate.text);
        if (urlData.gid || urlData.ark_token || urlData.ark_biz_param) {
          records.push(
            buildRecord({
              direct: urlData,
              cardTexts: flat.strings.map((s) => s.text),
              meta,
              rules,
              sourceType: 'protobuf_wire',
            }),
          );
        }
      } else if (bizCandidate) {
        const biz = decodeArkBizParam(bizCandidate.text);
        if (biz.ark_token && biz.host_gid) {
          records.push(
            buildRecord({
              direct: {
                gid: biz.host_gid,
                ark_token: biz.ark_token,
                ark_biz_param: bizCandidate.text,
                activity_id: biz.activity_id,
                share_key: biz.share_key,
                app_id: '',
                shareUrl: '',
              },
              cardTexts: flat.strings.map((s) => s.text),
              meta,
              rules,
              sourceType: 'protobuf_wire',
            }),
          );
        }
      }
    }
  }

  return records;
}

function dedupLocalRecords(records) {
  const byKey = new Map();
  for (const rec of records) {
    const key =
      rec.gid && rec.ark_token
        ? `${rec.gid}:${rec.ark_token}`
        : rec.ark_biz_param
          ? `biz:${rec.ark_biz_param}`
          : rec.shareUrl
            ? `url:${rec.shareUrl}`
            : `id:${rec.id}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, rec);
    } else {
      byKey.set(key, mergeRecordFields(existing, rec));
    }
  }
  return [...byKey.values()];
}

export function mergeRecordFields(existing, incoming) {
  const merged = { ...existing };
  for (const field of [
    'gid',
    'ark_token',
    'ark_biz_param',
    'activity_id',
    'share_key',
    'app_id',
    'shortCode',
    'miniAppName',
    'channelName',
    'groupId',
    'title',
    'desc',
    'authorName',
    'authorId',
    'postText',
    'postTime',
    'feedId',
    'shareUrl',
    'rawCardJson',
    'sourceHost',
    'sourcePath',
  ]) {
    if (!merged[field] && incoming[field]) {
      merged[field] = incoming[field];
    }
  }
  if (incoming.priceSource === 'game_verified') {
    if (incoming.authorName) merged.authorName = incoming.authorName;
    if (incoming.title) merged.title = incoming.title;
    if (incoming.desc) merged.desc = incoming.desc;
  } else if (incoming.desc && (!merged.desc || (incoming.desc.length > merged.desc.length && incoming.desc.includes('蜜薯')))) {
    merged.desc = incoming.desc;
  }
  if (incoming.remainingQuota !== null && incoming.remainingQuota !== undefined) {
    merged.remainingQuota = incoming.remainingQuota;
    if (
      merged.priceSource === 'game_verified' &&
      merged.price !== null &&
      merged.price !== undefined &&
      !incoming.desc
    ) {
      merged.desc = `以薯换福 · 实测收购价 ${merged.price} 币 · 还可收购 ${merged.remainingQuota} 个`;
    }
  }
  if (incoming.hostLevel !== null && incoming.hostLevel !== undefined) {
    merged.hostLevel = incoming.hostLevel;
  }
  if (merged.gid && merged.ark_token) merged.credentialKind = 'gid_token';
  else if (merged.ark_biz_param) merged.credentialKind = 'biz_param';
  else if (isMiniAppShareUrl(merged.shareUrl)) merged.credentialKind = 'short_link';
  else if (merged.shareUrl) merged.credentialKind = 'share_url';
  merged.credentialValid = isExportableCredential(merged);
  if (incoming.price !== null && incoming.price !== undefined) {
    const rank = { game_verified: 5, custom_regex: 4, card_desc: 3, channel_matched: 2, json_field: 2, post_text: 1 };
    const oldRank = rank[merged.priceSource] || 0;
    const newRank = rank[incoming.priceSource] || 0;
    if (merged.price === null || merged.price === undefined || newRank >= oldRank) {
      merged.price = incoming.price;
      merged.priceSource = incoming.priceSource;
    }
  }
  merged.activityMatched = Boolean(merged.activityMatched || incoming.activityMatched);
  merged.lastSeenAt = incoming.capturedAt || incoming.lastSeenAt || new Date().toISOString();
  return merged;
}

/**
 * Unified 4-layer parser entrypoint for captured HTTP/WS buffers and manual imports.
 */
export function parsePayload(input, meta = {}, rules = {}) {
  const isBuffer = Buffer.isBuffer(input);
  const buf = isBuffer ? input : Buffer.from(String(input || ''), 'utf8');
  const contentType = String(meta.contentType || '').toLowerCase();

  let parsedFormat = 'unknown';
  let records = [];

  const likelyBinary =
    contentType.includes('protobuf') ||
    contentType.includes('octet-stream') ||
    (isBuffer && buf.subarray(0, 512).includes(0));

  if (!likelyBinary) {
    const text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!text) {
      return { records: [], rawSnippet: '', parsedFormat: 'empty' };
    }

    const parsedJson = tryJsonParse(text);
    if (parsedJson) {
      parsedFormat = parsedJson?.log?.entries ? 'har' : 'json';
      records = parseJsonTree(parsedJson, meta, rules);
    } else {
      // Try line-oriented (JSONL / gid:token / URL / base64) first
      const lineRecords = parseLineOrientedText(text, meta, rules);
      if (lineRecords.length > 0) {
        parsedFormat = 'line_text';
        records = lineRecords;
      } else {
        // Fallback: carve JSON / URLs from HTML or mixed text
        parsedFormat = 'carved_text';
        records = parseBinaryOrMixedPayload(buf, meta, rules);
      }
    }
    return {
      records: dedupLocalRecords(records),
      rawSnippet: text.slice(0, 4096),
      parsedFormat,
    };
  }

  parsedFormat = 'binary_protobuf';
  records = parseBinaryOrMixedPayload(buf, meta, rules);
  return {
    records: dedupLocalRecords(records),
    rawSnippet: buf.subarray(0, 2048).toString('utf8').replace(/\uFFFD/g, '.'),
    parsedFormat,
  };
}

/**
 * Export records in formats strictly compatible with Image 2's import box:
 * "支持 gid:ark_token、分享链接、Base64/Hex ark_biz_param、QQ/微信卡片 JSON（一行一条，支持 # 注释，可直接导入别人导出的文本）"
 */
export function formatRecordsForExport(records, options = {}) {
  const {
    format = 'credential',
    includeComments = false,
    includeHeader = true,
    fallbackWhenIncomplete = false,
    allowShortLinks = false,
    filterSummary = '',
  } = options;

  const lines = [];
  const exportedEntries = [];

  for (const r of records) {
    let entry = '';
    if (format === 'credential') {
      if (!isExportableCredential(r) && !allowShortLinks) continue;
      if (r.gid && r.ark_token) entry = `${r.gid}:${r.ark_token}`;
      else if (r.ark_biz_param) entry = r.ark_biz_param;
      else if (isParameterizedShareUrl(r.shareUrl)) entry = r.shareUrl;
      else if (r.rawCardJson && /(?:ark_token|ark_biz_param|host_gid)/i.test(r.rawCardJson)) {
        entry = singleLineJson(r.rawCardJson);
      } else if (allowShortLinks && r.shareUrl) {
        entry = r.shareUrl;
      }
    } else if (format === 'gid_token' || format === 'gid_token_comment') {
      if (r.gid && r.ark_token) {
        entry = `${r.gid}:${r.ark_token}`;
      } else if (fallbackWhenIncomplete) {
        entry = r.ark_biz_param || (isParameterizedShareUrl(r.shareUrl) ? r.shareUrl : '') || (allowShortLinks ? r.shareUrl : '');
      }
    } else if (format === 'auto' || format === 'auto_comment') {
      if (r.gid && r.ark_token) entry = `${r.gid}:${r.ark_token}`;
      else if (r.ark_biz_param) entry = r.ark_biz_param;
      else if (r.shareUrl) entry = r.shareUrl;
      else if (r.rawCardJson) entry = singleLineJson(r.rawCardJson);
    } else if (format === 'share_url') {
      entry = r.shareUrl || (fallbackWhenIncomplete && r.gid && r.ark_token ? `${r.gid}:${r.ark_token}` : '');
    } else if (format === 'ark_biz_param') {
      entry = r.ark_biz_param || (fallbackWhenIncomplete && r.gid && r.ark_token ? `${r.gid}:${r.ark_token}` : '');
    } else if (format === 'card_json') {
      if (r.rawCardJson) entry = singleLineJson(r.rawCardJson);
      else if (fallbackWhenIncomplete && r.gid && r.ark_token) entry = `${r.gid}:${r.ark_token}`;
    }

    if (!entry) continue;
    exportedEntries.push({ record: r, entry });
  }

  const withComments = Boolean(includeComments) || format === 'gid_token_comment' || format === 'auto_comment';
  if (withComments && includeHeader) {
    lines.push(`# QQ经典农场分享记录导出 | 时间: ${new Date().toLocaleString('zh-CN', { hour12: false })} | 数量: ${exportedEntries.length}${filterSummary ? ` | 条件: ${filterSummary}` : ''}`);
  }

  for (const { record: r, entry } of exportedEntries) {
    if (withComments) {
      const priceTag =
        r.priceSource === 'game_verified'
          ? '(实测)'
          : r.priceSource === 'channel_matched'
            ? '(频道标价)'
            : '';
      const priceLabel =
        r.price !== null && r.price !== undefined
          ? `${r.price} 福气币${priceTag}`
          : '未知';
      const ts = r.lastSeenAt || r.capturedAt;
      const parts = [
        `收购价: ${priceLabel}`,
        r.remainingQuota !== null && r.remainingQuota !== undefined ? `剩余额度: ${r.remainingQuota}个` : '',
        r.authorName ? `作者: ${r.authorName}` : '',
        r.gid ? `GID: ${r.gid}` : '',
        ts ? `时间: ${ts.slice(0, 19).replace('T', ' ')}` : '',
      ].filter(Boolean);
      lines.push(`# ${parts.join(' | ')}`);
    }
    lines.push(entry);
  }

  return {
    text: lines.join('\n') + (lines.length ? '\n' : ''),
    count: exportedEntries.length,
  };
}

function singleLineJson(raw) {
  try {
    return JSON.stringify(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch {
    return String(raw).replace(/\r?\n/g, ' ').trim();
  }
}
