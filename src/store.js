import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GameProtocolDecoder } from './game-protocol.js';
import {
  DEFAULT_ACTIVITY_KEYWORDS,
  extractPriceFromTexts,
  isExportableCredential,
  mergeRecordFields,
  parsePayload,
} from './parser.js';
import { TsdkDecryptor } from './tsdk.js';

const DEFAULT_PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_TARGET_HOSTS = [
  'pd.qq.com',
  '*.pd.qq.com',
  'qun.qq.com',
  '*.qun.qq.com',
  'guild.qq.com',
  '*.guild.qq.com',
  'm.q.qq.com',
  'q.qq.com',
  '*.nqf.qq.com',
  'pro.qq.com',
  '*.pro.qq.com',
  'channel.qq.com',
  '*.channel.qq.com',
  'api.qq.com',
  'cgi.qq.com',
  '*.qzone.qq.com',
];

export const DEFAULT_SETTINGS = {
  proxyPort: 8910,
  uiPort: 8911,
  targetHosts: [...DEFAULT_TARGET_HOSTS],
  interceptAllQq: false,
  saveRawLogs: true,
  persistentCa: false,
  customPriceRegex: '',
  activityKeywords: DEFAULT_ACTIVITY_KEYWORDS.join('|'),
  onebotWsUrl: '',
  onebotToken: '',
  onebotGroupIds: '',
  channelFeedFilterEnabled: false,
  channelFeedMinPrice: 400,
  channelFeedHideSoldOut: true,
  tsdkWasmPath: '',
};

const MAX_TRAFFIC_RING = 200;
const MAX_TRAFFIC_PREVIEW_BYTES = 32 * 1024;
const MAX_RAW_LOG_BYTES = 512 * 1024;

export function sanitizePathForLog(reqPath) {
  return String(reqPath || '').replace(/([?&](?:code|ticket|token|skey|p_skey|pskey)=)[^&#\s]*/gi, '$1***');
}

function canonicalRecordKey(rec) {
  if (rec.gid && rec.ark_token) {
    return `${rec.gid}:${rec.ark_token}`;
  }
  if (rec.ark_biz_param) {
    return `biz:${rec.ark_biz_param}`;
  }
  if (rec.shareUrl) {
    return `url:${rec.shareUrl}`;
  }
  return `id:${rec.id}`;
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tempPath, filePath);
}

/**
 * Persistent storage for settings, parsed share records, observed hosts,
 * captured traffic previews, raw session JSONL logs, and exported TXT files.
 */
export class Store {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.projectRoot = options.projectRoot || DEFAULT_PROJECT_ROOT;
    this.settingsPath = path.join(dataDir, 'settings.json');
    this.recordsPath = path.join(dataDir, 'records.json');
    this.logsRoot = path.join(dataDir, 'logs');
    this.exportsRoot = path.join(dataDir, 'exports');

    this.settings = { ...DEFAULT_SETTINGS, targetHosts: [...DEFAULT_TARGET_HOSTS] };
    this.records = [];
    this.recordsByKey = new Map();
    this.observedHosts = new Map();
    this.trafficRing = [];
    this.trafficById = new Map();
    this.trafficSeq = 0;

    this.tsdkDecryptor = options.tsdkDecryptor || new TsdkDecryptor({ projectRoot: this.projectRoot });
    this.gameProtocolDecoder = new GameProtocolDecoder(this.tsdkDecryptor);
    this.channelFilterStats = { pagesFiltered: 0, totalFeedsSeen: 0, matchedFeedsKept: 0, soldOutSkipped: 0 };
    this.knownSoldOutByGid = new Map();
    this.knownSoldOutByAuthorPrice = new Map();
    this.gameWsConnected = false;
    this.gameWsLastFrameAt = null;

    this.currentSessionDir = null;
    this.rawLogStream = null;
    this.rawLogPath = null;
    this.listeners = new Set();
    this.persistTimer = null;
  }

  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.mkdir(this.logsRoot, { recursive: true });
    await fs.mkdir(this.exportsRoot, { recursive: true });

    if (existsSync(this.settingsPath)) {
      try {
        const raw = JSON.parse(await fs.readFile(this.settingsPath, 'utf8'));
        this.settings = this.#normalizeSettings(raw);
      } catch {
        this.settings = { ...DEFAULT_SETTINGS, targetHosts: [...DEFAULT_TARGET_HOSTS] };
      }
    } else {
      await writeJsonAtomic(this.settingsPath, this.settings);
    }

    if (existsSync(this.recordsPath)) {
      try {
        const loaded = JSON.parse(await fs.readFile(this.recordsPath, 'utf8'));
        if (Array.isArray(loaded)) {
          this.records = loaded.map((rec) => ({
            ...rec,
            credentialValid: isExportableCredential(rec),
          }));
          const todayKey = this.#localDateKey(Date.now());
          for (const rec of this.records) {
            this.recordsByKey.set(canonicalRecordKey(rec), rec);
            if (rec.remainingQuota === 0 && this.#localDateKey(rec.lastSeenAt || rec.capturedAt) === todayKey) {
              this.#rememberKnownSoldOut(rec);
            }
          }
        }
      } catch {
        this.records = [];
        this.recordsByKey.clear();
      }
    }
  }

  async initCrypto() {
    await this.tsdkDecryptor.init(this.settings.tsdkWasmPath || '');
    return this.tsdkDecryptor.getStatus();
  }

  getCryptoStatus() {
    return this.tsdkDecryptor.getStatus();
  }

  #normalizeSettings(raw) {
    const port = Number(raw?.proxyPort);
    const uiPort = Number(raw?.uiPort);
    const hosts = Array.isArray(raw?.targetHosts)
      ? raw.targetHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
      : [...DEFAULT_TARGET_HOSTS];
    const minFeedPrice = Number(raw?.channelFeedMinPrice);
    return {
      proxyPort: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_SETTINGS.proxyPort,
      uiPort: Number.isInteger(uiPort) && uiPort >= 1024 && uiPort <= 65535 ? uiPort : DEFAULT_SETTINGS.uiPort,
      targetHosts: [...new Set(hosts)],
      interceptAllQq: Boolean(raw?.interceptAllQq),
      saveRawLogs: raw?.saveRawLogs !== undefined ? Boolean(raw.saveRawLogs) : DEFAULT_SETTINGS.saveRawLogs,
      persistentCa: Boolean(raw?.persistentCa),
      customPriceRegex: typeof raw?.customPriceRegex === 'string' ? raw.customPriceRegex : '',
      activityKeywords:
        typeof raw?.activityKeywords === 'string' && raw.activityKeywords.trim()
          ? raw.activityKeywords.trim()
          : DEFAULT_SETTINGS.activityKeywords,
      onebotWsUrl: typeof raw?.onebotWsUrl === 'string' ? raw.onebotWsUrl.trim() : '',
      onebotToken: typeof raw?.onebotToken === 'string' ? raw.onebotToken.trim() : '',
      onebotGroupIds: typeof raw?.onebotGroupIds === 'string' ? raw.onebotGroupIds.trim() : '',
      channelFeedFilterEnabled: Boolean(raw?.channelFeedFilterEnabled),
      channelFeedMinPrice:
        Number.isFinite(minFeedPrice) && minFeedPrice >= 0 ? Math.floor(minFeedPrice) : DEFAULT_SETTINGS.channelFeedMinPrice,
      channelFeedHideSoldOut:
        raw?.channelFeedHideSoldOut !== undefined ? Boolean(raw.channelFeedHideSoldOut) : DEFAULT_SETTINGS.channelFeedHideSoldOut,
      tsdkWasmPath: typeof raw?.tsdkWasmPath === 'string' ? raw.tsdkWasmPath.trim() : '',
    };
  }

  getSettings() {
    return { ...this.settings, targetHosts: [...this.settings.targetHosts] };
  }

  async saveSettings(partial) {
    const merged = this.#normalizeSettings({ ...this.settings, ...partial });
    this.settings = merged;
    await writeJsonAtomic(this.settingsPath, merged);
    this.emit('settings', this.getSettings());
    return this.getSettings();
  }

  async addHostPattern(pattern) {
    const normalized = String(pattern || '').trim().toLowerCase();
    if (!normalized) throw new Error('域名不能为空');
    if (!this.settings.targetHosts.includes(normalized)) {
      this.settings.targetHosts = [...this.settings.targetHosts, normalized];
      await writeJsonAtomic(this.settingsPath, this.settings);
      this.emit('settings', this.getSettings());
    }
    return this.getSettings();
  }

  async removeHostPattern(pattern) {
    const normalized = String(pattern || '').trim().toLowerCase();
    this.settings.targetHosts = this.settings.targetHosts.filter((h) => h !== normalized);
    await writeJsonAtomic(this.settingsPath, this.settings);
    this.emit('settings', this.getSettings());
    return this.getSettings();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event, data) {
    for (const listener of this.listeners) {
      try {
        listener(event, data);
      } catch {
        // Ignore broken SSE listeners.
      }
    }
  }

  async startSession() {
    await this.endSession();
    this.gameProtocolDecoder.resetSession();
    this.channelFilterStats = { pagesFiltered: 0, totalFeedsSeen: 0, matchedFeedsKept: 0, soldOutSkipped: 0 };
    this.gameWsConnected = false;
    this.gameWsLastFrameAt = null;
    const sessionDir = path.join(this.logsRoot, `session-${Date.now()}`);
    await fs.mkdir(sessionDir, { recursive: true });
    this.currentSessionDir = sessionDir;
    this.rawLogPath = path.join(sessionDir, 'raw-traffic.jsonl');
    if (this.settings.saveRawLogs) {
      this.rawLogStream = createWriteStream(this.rawLogPath, { flags: 'a', encoding: 'utf8' });
      this.rawLogStream.on('error', () => {});
    }
    return sessionDir;
  }

  async endSession() {
    if (this.rawLogStream) {
      await new Promise((resolve) => {
        this.rawLogStream.end(resolve);
      });
      this.rawLogStream = null;
    }
    if (this.gameWsConnected) {
      this.gameWsConnected = false;
      this.emit('game_ws', { connected: false, lastFrameAt: this.gameWsLastFrameAt });
    }
    await this.flushRecords();
  }

  recordChannelFilterStat(result) {
    if (!result) return;
    this.channelFilterStats = {
      pagesFiltered: this.channelFilterStats.pagesFiltered + Number(result.pagesScanned || 1),
      totalFeedsSeen: this.channelFilterStats.totalFeedsSeen + Number(result.originalCount || 0),
      matchedFeedsKept: this.channelFilterStats.matchedFeedsKept + Number(result.matchedCount || 0),
      soldOutSkipped: this.channelFilterStats.soldOutSkipped + Number(result.soldOutSkipped || 0),
    };
    this.emit('channel_filter', { ...this.channelFilterStats });
  }

  recordHostSeen(host, port, intercepted) {
    const key = String(host || '').toLowerCase();
    if (!key) return;
    const prev = this.observedHosts.get(key);
    const next = {
      host: key,
      port: Number(port) || 443,
      count: (prev?.count || 0) + 1,
      intercepted: Boolean(intercepted),
      lastSeenAt: new Date().toISOString(),
    };
    this.observedHosts.set(key, next);
    this.emit('host', next);
  }

  getObservedHosts() {
    return [...this.observedHosts.values()].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  }

  #localDateKey(ts) {
    const d = ts ? new Date(ts) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  #rememberKnownSoldOut(rec) {
    if (!rec) return;
    const gid = rec.gid || '';
    const author = String(rec.authorName || '').trim();
    const hasPrice = rec.price !== null && rec.price !== undefined;
    const apKey = author && hasPrice ? `${author}|${rec.price}` : '';
    const ts = rec.lastSeenAt || rec.capturedAt || new Date().toISOString();
    const dateKey = this.#localDateKey(ts);

    if (rec.remainingQuota === 0) {
      const info = { gid, authorName: author, price: hasPrice ? rec.price : null, dateKey, lastSeenAt: ts };
      if (gid) this.knownSoldOutByGid.set(gid, info);
      if (apKey) this.knownSoldOutByAuthorPrice.set(apKey, info);
    } else if (rec.remainingQuota !== null && rec.remainingQuota !== undefined && rec.remainingQuota > 0) {
      if (gid) this.knownSoldOutByGid.delete(gid);
      if (apKey) this.knownSoldOutByAuthorPrice.delete(apKey);
    }
  }

  #syncShortLinkQuota(shop) {
    if (!shop || shop.remainingQuota === null || shop.remainingQuota === undefined) return 0;
    const shopAuthor = String(shop.authorName || '').trim();
    const shopHasPrice = shop.price !== null && shop.price !== undefined;
    const shopDay = this.#localDateKey(shop.capturedAt || shop.lastSeenAt || Date.now());
    let synced = 0;

    for (let i = 0; i < this.records.length; i += 1) {
      const rec = this.records[i];
      if (isExportableCredential(rec)) continue;
      if (shopDay && this.#localDateKey(rec.lastSeenAt || rec.capturedAt) !== shopDay) continue;

      const byUrl = Boolean(shop.shareUrl && rec.shareUrl && rec.shareUrl === shop.shareUrl);
      const byAuthorPrice = Boolean(
        shopAuthor &&
          String(rec.authorName || '').trim() === shopAuthor &&
          shopHasPrice &&
          rec.price === shop.price,
      );
      if (!byUrl && !byAuthorPrice) continue;

      const nextTs = shop.capturedAt || shop.lastSeenAt || new Date().toISOString();
      if (rec.remainingQuota !== shop.remainingQuota || rec.lastSeenAt !== nextTs) {
        const updated = { ...rec, remainingQuota: shop.remainingQuota, lastSeenAt: nextTs };
        this.records[i] = updated;
        this.recordsByKey.set(canonicalRecordKey(updated), updated);
        synced += 1;
      }
    }
    return synced;
  }

  #applyShopUpdate(shopUpdate) {
    if (!shopUpdate || !shopUpdate.gid) return 0;
    let updatedCount = 0;
    let matchedShareUrl = '';
    for (let i = 0; i < this.records.length; i += 1) {
      const rec = this.records[i];
      if (rec.gid !== shopUpdate.gid) continue;
      const merged = mergeRecordFields(rec, {
        price: shopUpdate.price,
        priceSource: 'game_verified',
        remainingQuota: shopUpdate.remainingQuota,
        hostLevel: shopUpdate.hostLevel,
        authorName: shopUpdate.authorName || rec.authorName,
        title: shopUpdate.title || rec.title,
        desc: shopUpdate.desc || rec.desc,
        capturedAt: shopUpdate.capturedAt,
      });
      this.records[i] = merged;
      this.recordsByKey.set(canonicalRecordKey(merged), merged);
      if (!matchedShareUrl && merged.shareUrl) matchedShareUrl = merged.shareUrl;
      this.#rememberKnownSoldOut(merged);
      updatedCount += 1;
    }
    if (updatedCount === 0) {
      this.#rememberKnownSoldOut({
        gid: shopUpdate.gid,
        authorName: shopUpdate.authorName,
        price: shopUpdate.price,
        remainingQuota: shopUpdate.remainingQuota,
        lastSeenAt: shopUpdate.capturedAt,
      });
    }
    updatedCount += this.#syncShortLinkQuota({ ...shopUpdate, shareUrl: matchedShareUrl });
    return updatedCount;
  }

  #applyQuotaUpdate(quotaUpdate) {
    if (!quotaUpdate || !quotaUpdate.gid) return 0;
    const nowTs = quotaUpdate.capturedAt || new Date().toISOString();
    let updatedCount = 0;
    let latestSample = null;

    for (let i = 0; i < this.records.length; i += 1) {
      const rec = this.records[i];
      if (rec.gid !== quotaUpdate.gid) continue;

      let nextQuota = null;
      if (quotaUpdate.remainingQuota !== null && quotaUpdate.remainingQuota !== undefined) {
        nextQuota = Math.max(0, Math.floor(Number(quotaUpdate.remainingQuota)));
      } else if (Number.isFinite(quotaUpdate.delta)) {
        if (rec.remainingQuota === null || rec.remainingQuota === undefined) continue;
        nextQuota = Math.max(0, rec.remainingQuota + Math.trunc(quotaUpdate.delta));
      }
      if (nextQuota === null || !Number.isFinite(nextQuota)) continue;

      const updatedDesc =
        rec.priceSource === 'game_verified' && rec.price !== null && rec.price !== undefined
          ? `以薯换福 · 实测收购价 ${rec.price} 币 · 还可收购 ${nextQuota} 个`
          : rec.desc;

      const updated = {
        ...rec,
        remainingQuota: nextQuota,
        desc: updatedDesc,
        lastSeenAt: nowTs,
      };
      this.records[i] = updated;
      this.recordsByKey.set(canonicalRecordKey(updated), updated);
      this.#rememberKnownSoldOut(updated);
      latestSample = updated;
      updatedCount += 1;
    }

    if (latestSample) {
      updatedCount += this.#syncShortLinkQuota(latestSample);
    } else if (quotaUpdate.remainingQuota === 0) {
      this.#rememberKnownSoldOut({
        gid: quotaUpdate.gid,
        remainingQuota: 0,
        lastSeenAt: nowTs,
      });
    }
    return updatedCount;
  }

  #applyHostUpdate(hostUpdate) {
    if (!hostUpdate || !hostUpdate.gid) return 0;
    let updatedCount = 0;
    for (let i = 0; i < this.records.length; i += 1) {
      const rec = this.records[i];
      if (rec.gid !== hostUpdate.gid) continue;

      const patch = {};
      if (!rec.authorName && hostUpdate.authorName) patch.authorName = hostUpdate.authorName;
      if ((rec.hostLevel === null || rec.hostLevel === undefined) && hostUpdate.hostLevel !== null && hostUpdate.hostLevel !== undefined) {
        patch.hostLevel = hostUpdate.hostLevel;
      }
      if (!rec.title && hostUpdate.title) patch.title = hostUpdate.title;

      const isGenericDesc = !rec.desc || rec.desc === `游戏内解析铺子 (${rec.gid})`;
      if (rec.priceSource !== 'game_verified' && isGenericDesc && hostUpdate.desc && rec.desc !== hostUpdate.desc) {
        patch.desc = hostUpdate.desc;
      }

      if (Object.keys(patch).length === 0) continue;
      const updated = {
        ...rec,
        ...patch,
        lastSeenAt: hostUpdate.capturedAt || rec.lastSeenAt || new Date().toISOString(),
      };
      this.records[i] = updated;
      this.recordsByKey.set(canonicalRecordKey(updated), updated);
      updatedCount += 1;
    }
    return updatedCount;
  }

  #findMatchingChannelPost(rec) {
    if (
      !rec ||
      !rec.credentialValid ||
      rec.sourceType !== 'game_ws' ||
      rec.priceSource === 'game_verified' ||
      (rec.price !== null && rec.price !== undefined)
    ) {
      return null;
    }
    const targetAuthor = typeof rec.authorName === 'string' ? rec.authorName.trim() : '';
    if (!targetAuthor) return null;

    const recTs = Date.parse(rec.capturedAt || 0);
    let best = null;
    let bestDiff = Infinity;
    let bestTs = 0;

    for (const cand of this.records) {
      if (isExportableCredential(cand)) continue;
      if (cand.price === null || cand.price === undefined) continue;
      if (String(cand.authorName || '').trim() !== targetAuthor) continue;

      const candTs = Date.parse(cand.capturedAt || 0);
      const bothValid = Number.isFinite(recTs) && recTs > 0 && Number.isFinite(candTs) && candTs > 0;
      const diff = bothValid ? Math.abs(recTs - candTs) : 0;
      if (bothValid && diff > 24 * 3600_000) continue;

      if (!best || diff < bestDiff || (diff === bestDiff && candTs > bestTs)) {
        best = cand;
        bestDiff = diff;
        bestTs = candTs;
      }
    }
    return best;
  }

  #applyChannelPriceFallbacks(targetGid = null) {
    let updatedCount = 0;
    for (let i = 0; i < this.records.length; i += 1) {
      const rec = this.records[i];
      if (targetGid && rec.gid !== targetGid) continue;
      const matchedPost = this.#findMatchingChannelPost(rec);
      if (!matchedPost) continue;

      const updated = {
        ...rec,
        price: matchedPost.price,
        priceSource: 'channel_matched',
        postText: rec.postText || matchedPost.postText || '',
        shareUrl: rec.shareUrl || matchedPost.shareUrl || '',
        lastSeenAt: rec.lastSeenAt || new Date().toISOString(),
      };
      this.records[i] = updated;
      this.recordsByKey.set(canonicalRecordKey(updated), updated);
      updatedCount += 1;
    }
    return updatedCount;
  }

  #processCapturedPayload(bodyBuf, meta, rules, gameDecoder) {
    const isGameWs =
      (meta.sourceType === 'ws_send' || meta.sourceType === 'ws_recv') &&
      String(meta.host || '').toLowerCase().includes('nqf.qq.com');

    if (isGameWs && gameDecoder) {
      const wsRes = gameDecoder.decodeFrame(bodyBuf, meta);
      const { added, updated } = this.#upsertRecords(wsRes.records);
      for (const rec of wsRes.records) {
        this.#rememberKnownSoldOut(rec);
      }
      const shopUpdated = wsRes.shopUpdate ? this.#applyShopUpdate(wsRes.shopUpdate) : 0;
      const quotaUpdated = wsRes.quotaUpdate ? this.#applyQuotaUpdate(wsRes.quotaUpdate) : 0;
      const hostUpdated = wsRes.hostUpdate ? this.#applyHostUpdate(wsRes.hostUpdate) : 0;
      const fallbackTargetGid = wsRes.hostUpdate?.gid || wsRes.records[0]?.gid || null;
      const channelMatched = fallbackTargetGid && !wsRes.shopUpdate ? this.#applyChannelPriceFallbacks(fallbackTargetGid) : 0;
      if (wsRes.handled) {
        if (wsRes.records.length > 0 && meta.sourceType === 'ws_send') {
          this.emit('game_click', {
            kind: 'ark_click',
            gid: wsRes.records[0].gid,
            capturedAt: meta.capturedAt,
          });
        }
        if (wsRes.shopUpdate) {
          this.emit('game_result', {
            kind: 'shop_verified',
            ...wsRes.shopUpdate,
          });
        }
        if (wsRes.hostUpdate) {
          this.emit('game_visit', {
            kind: 'visit_enter',
            ...wsRes.hostUpdate,
          });
        }
        return {
          parsedFormat: wsRes.decrypted ? 'game_ws_decrypted' : 'game_ws',
          parsedCount: wsRes.records.length,
          addedCount: added.length,
          updatedCount: updated.length + shopUpdated + quotaUpdated + hostUpdated + channelMatched,
        };
      }
    }

    const parsed = parsePayload(bodyBuf, meta, rules);
    const { added, updated } = this.#upsertRecords(parsed.records);
    const isChannelHttp = String(meta.host || '').toLowerCase().includes('pd.qq.com');
    const channelMatched = isChannelHttp && parsed.records.length > 0 ? this.#applyChannelPriceFallbacks(null) : 0;
    return {
      parsedFormat: parsed.parsedFormat,
      parsedCount: parsed.records.length,
      addedCount: added.length,
      updatedCount: updated.length + channelMatched,
    };
  }

  recordTrafficAndParse(entry) {
    const capturedAt = entry.capturedAt || new Date().toISOString();
    const safePath = sanitizePathForLog(entry.path || '');
    const bodyBuf = Buffer.isBuffer(entry.bodyBuffer)
      ? entry.bodyBuffer
      : Buffer.from(String(entry.bodyText || ''), 'utf8');

    const rules = {
      customPriceRegex: this.settings.customPriceRegex,
      activityKeywords: this.settings.activityKeywords,
    };
    const meta = {
      host: entry.host || '',
      path: safePath,
      contentType: entry.contentType || '',
      sourceType: entry.sourceType || 'https',
      capturedAt,
    };

    const isGameWs =
      (meta.sourceType === 'ws_send' || meta.sourceType === 'ws_recv') &&
      meta.host.toLowerCase().includes('nqf.qq.com');
    if (isGameWs) {
      const wasConnected = this.gameWsConnected;
      this.gameWsConnected = true;
      this.gameWsLastFrameAt = capturedAt;
      if (!wasConnected) {
        this.emit('game_ws', { connected: true, lastFrameAt: capturedAt });
      }
    }

    const outcome = this.#processCapturedPayload(bodyBuf, meta, rules, this.gameProtocolDecoder);

    if (this.settings.saveRawLogs && this.rawLogStream) {
      const sliced = bodyBuf.subarray(0, MAX_RAW_LOG_BYTES);
      const isBinary = String(entry.contentType || '').toLowerCase().includes('protobuf') || sliced.subarray(0, 512).includes(0);
      const logLine = JSON.stringify({
        ts: capturedAt,
        host: meta.host,
        path: safePath,
        method: entry.method || 'GET',
        statusCode: entry.statusCode || 200,
        contentType: meta.contentType,
        sourceType: meta.sourceType,
        encoding: isBinary ? 'base64' : 'utf8',
        body: isBinary ? sliced.toString('base64') : sliced.toString('utf8'),
        parsedCount: outcome.parsedCount,
      });
      this.rawLogStream.write(`${logLine}\n`);
    }

    this.trafficSeq += 1;
    const id = `t_${this.trafficSeq}_${crypto.randomBytes(3).toString('hex')}`;
    const previewBuf = bodyBuf.subarray(0, MAX_TRAFFIC_PREVIEW_BYTES);
    const previewText = previewBuf.toString('utf8').replace(/\uFFFD/g, '.');
    const summaryItem = {
      id,
      capturedAt,
      host: meta.host,
      path: safePath,
      method: entry.method || 'GET',
      statusCode: entry.statusCode || 200,
      contentType: meta.contentType,
      sourceType: meta.sourceType,
      bytes: bodyBuf.length,
      parsedFormat: outcome.parsedFormat,
      parsedCount: outcome.parsedCount,
    };
    const fullItem = { ...summaryItem, preview: previewText };

    this.trafficRing.unshift(fullItem);
    this.trafficById.set(id, fullItem);
    if (this.trafficRing.length > MAX_TRAFFIC_RING) {
      const dropped = this.trafficRing.pop();
      if (dropped) this.trafficById.delete(dropped.id);
    }

    this.emit('traffic', summaryItem);
    if (outcome.addedCount > 0 || outcome.updatedCount > 0) {
      this.#schedulePersist();
      this.emit('record', { addedCount: outcome.addedCount, updatedCount: outcome.updatedCount, stats: this.getStats() });
    }

    return {
      traffic: summaryItem,
      parsedCount: outcome.parsedCount,
      addedCount: outcome.addedCount,
      updatedCount: outcome.updatedCount,
    };
  }

  ingestParsedRecords(records) {
    if (!Array.isArray(records) || records.length === 0) {
      return { addedCount: 0, updatedCount: 0 };
    }
    const { added, updated } = this.#upsertRecords(records);
    if (added.length > 0 || updated.length > 0) {
      this.#schedulePersist();
      this.emit('record', { addedCount: added.length, updatedCount: updated.length, stats: this.getStats() });
    }
    return { addedCount: added.length, updatedCount: updated.length };
  }

  async importText(content, meta = {}) {
    const rules = {
      customPriceRegex: this.settings.customPriceRegex,
      activityKeywords: this.settings.activityKeywords,
    };
    const parsed = parsePayload(content, { ...meta, sourceType: meta.sourceType || 'manual_import' }, rules);
    const { added, updated } = this.#upsertRecords(parsed.records);
    await this.flushRecords();
    if (added.length > 0 || updated.length > 0) {
      this.emit('record', { addedCount: added.length, updatedCount: updated.length, stats: this.getStats() });
    }
    return {
      parsedFormat: parsed.parsedFormat,
      totalParsed: parsed.records.length,
      addedCount: added.length,
      updatedCount: updated.length,
      records: parsed.records,
    };
  }

  async importProtocolCaptureDir(dirPath) {
    const targetDir = path.resolve(String(dirPath || '').trim());
    if (!targetDir || !existsSync(targetDir)) {
      throw new Error('抓包目录不存在');
    }
    const stat = await fs.stat(targetDir);
    if (!stat.isDirectory()) {
      throw new Error('指定路径不是目录');
    }

    await this.initCrypto();
    const entries = await fs.readdir(targetDir, { withFileTypes: true });
    const binFiles = entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.bin'))
      .map((e) => e.name)
      .sort();

    if (binFiles.length === 0) {
      throw new Error('目录下未找到任何 .bin 协议帧文件');
    }

    const decoder = new GameProtocolDecoder(this.tsdkDecryptor);
    let decodedCount = 0;
    let addedCount = 0;
    let updatedCount = 0;

    for (const name of binFiles) {
      const fullPath = path.join(targetDir, name);
      const [buf, fstat] = await Promise.all([fs.readFile(fullPath), fs.stat(fullPath)]);
      const res = decoder.decodeFrame(buf, {
        host: 'gate-obt.nqf.qq.com',
        path: '/prod/ws',
        sourceType: name.includes('-send') ? 'ws_send' : 'ws_recv',
        capturedAt: fstat.mtime.toISOString(),
      });
      if (res.records.length > 0) {
        decodedCount += res.records.length;
        const up = this.#upsertRecords(res.records);
        addedCount += up.added.length;
        updatedCount += up.updated.length;
      }
      if (res.shopUpdate) {
        updatedCount += this.#applyShopUpdate(res.shopUpdate);
      }
      if (res.quotaUpdate) {
        updatedCount += this.#applyQuotaUpdate(res.quotaUpdate);
      }
      if (res.hostUpdate) {
        updatedCount += this.#applyHostUpdate(res.hostUpdate);
      }
    }

    updatedCount += this.#applyChannelPriceFallbacks();
    await this.flushRecords();
    if (addedCount > 0 || updatedCount > 0) {
      this.emit('record', { addedCount, updatedCount, stats: this.getStats() });
    }

    return {
      filesScanned: binFiles.length,
      decodedCount,
      addedCount,
      updatedCount,
      tsdkReady: this.tsdkDecryptor.isReady(),
    };
  }

  async reparseAll() {
    await this.initCrypto();
    const rules = {
      customPriceRegex: this.settings.customPriceRegex,
      activityKeywords: this.settings.activityKeywords,
    };
    const keywords = (rules.activityKeywords || DEFAULT_ACTIVITY_KEYWORDS.join('|'))
      .split(/[|｜,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    let reparsedLogs = 0;
    let addedFromLogs = 0;
    let updatedRecords = 0;

    // 1. Re-evaluate existing records' prices & activity keywords (preserve game_verified & channel_matched prices)
    for (const rec of this.records) {
      if (rec.priceSource !== 'game_verified' && rec.priceSource !== 'channel_matched') {
        const { price, priceSource } = extractPriceFromTexts({
          cardTexts: [rec.desc, rec.title],
          postText: rec.postText,
          customRegex: rules.customPriceRegex,
        });
        if (price !== null && (rules.customPriceRegex || rec.price === null || priceSource === 'card_desc')) {
          if (rec.price !== price || rec.priceSource !== priceSource) {
            rec.price = price;
            rec.priceSource = priceSource;
            updatedRecords += 1;
          }
        }
      }
      const joined = [rec.desc, rec.title, rec.postText, rec.miniAppName].filter(Boolean).join(' ');
      const matched =
        keywords.some((kw) => joined.includes(kw)) ||
        Boolean(rec.ark_biz_param || rec.ark_token) ||
        (rec.shareUrl || '').includes('nqf.qq.com');
      if (rec.activityMatched !== matched) {
        rec.activityMatched = matched;
        updatedRecords += 1;
      }
      const valid = isExportableCredential(rec);
      if (rec.credentialValid !== valid) {
        rec.credentialValid = valid;
        updatedRecords += 1;
      }
    }

    // 2. Discover all raw-traffic.jsonl files under logsRoot (plus current rawLogPath)
    const logFiles = new Set();
    if (existsSync(this.logsRoot)) {
      const entries = await fs.readdir(this.logsRoot, { withFileTypes: true });
      const sessions = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      for (const sName of sessions) {
        const candidate = path.join(this.logsRoot, sName, 'raw-traffic.jsonl');
        if (existsSync(candidate)) logFiles.add(candidate);
      }
    }
    if (this.rawLogPath && existsSync(this.rawLogPath)) {
      logFiles.add(this.rawLogPath);
    }

    for (const logFile of logFiles) {
      const replayDecoder = new GameProtocolDecoder(this.tsdkDecryptor);
      const rawContent = await fs.readFile(logFile, 'utf8');
      for (const line of rawContent.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          reparsedLogs += 1;
          const bodyBuf = item.encoding === 'base64'
            ? Buffer.from(item.body || '', 'base64')
            : Buffer.from(item.body || '', 'utf8');
          const outcome = this.#processCapturedPayload(
            bodyBuf,
            {
              host: item.host,
              path: sanitizePathForLog(item.path),
              contentType: item.contentType,
              sourceType: item.sourceType,
              capturedAt: item.ts,
            },
            rules,
            replayDecoder,
          );
          addedFromLogs += outcome.addedCount;
          updatedRecords += outcome.updatedCount;
        } catch {
          // Skip malformed log line.
        }
      }
    }

    updatedRecords += this.#applyChannelPriceFallbacks();
    await this.flushRecords();
    this.emit('record', { addedCount: addedFromLogs, updatedCount: updatedRecords, stats: this.getStats() });
    return { reparsedLogs, addedFromLogs, updatedRecords, tsdkReady: this.tsdkDecryptor.isReady() };
  }

  #upsertRecords(incomingList) {
    const added = [];
    const updated = [];
    for (const rec of incomingList) {
      const key = canonicalRecordKey(rec);
      const existing = this.recordsByKey.get(key);
      if (!existing) {
        this.records.push(rec);
        this.recordsByKey.set(key, rec);
        added.push(rec);
      } else {
        const merged = mergeRecordFields(existing, rec);
        const idx = this.records.indexOf(existing);
        if (idx >= 0) this.records[idx] = merged;
        this.recordsByKey.set(key, merged);
        updated.push(merged);
      }
    }
    return { added, updated };
  }

  #schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushRecords().catch(() => {});
    }, 500);
  }

  async flushRecords() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await writeJsonAtomic(this.recordsPath, this.records);
  }

  getTrafficList() {
    return this.trafficRing.map(({ preview: _preview, ...summary }) => summary);
  }

  getTrafficDetail(id) {
    return this.trafficById.get(id) || null;
  }

  getStats() {
    let completeCount = 0;
    let shareLinkCount = 0;
    let usableCount = 0;
    let validCount = 0;
    let shortLinkCount = 0;
    let soldOutCount = 0;
    let hasQuotaCount = 0;
    let maxPrice = null;
    let maxValidPrice = null;
    for (const r of this.records) {
      const hasGidToken = Boolean(r.gid && r.ark_token);
      const hasShareUrl = Boolean(r.shareUrl);
      const hasBiz = Boolean(r.ark_biz_param);
      const valid = isExportableCredential(r);
      if (hasGidToken) completeCount += 1;
      if (hasShareUrl) shareLinkCount += 1;
      if (hasGidToken || hasShareUrl || hasBiz) usableCount += 1;
      if (valid) {
        validCount += 1;
        if (r.remainingQuota === 0) soldOutCount += 1;
        else if (r.remainingQuota !== null && r.remainingQuota !== undefined && r.remainingQuota > 0) hasQuotaCount += 1;
      } else {
        shortLinkCount += 1;
      }
      if (r.price !== null && r.price !== undefined) {
        if (maxPrice === null || r.price > maxPrice) maxPrice = r.price;
        if (valid && (maxValidPrice === null || r.price > maxValidPrice)) {
          maxValidPrice = r.price;
        }
      }
    }
    return {
      totalStored: this.records.length,
      completeCount,
      shareLinkCount,
      usableCount,
      validCount,
      shortLinkCount,
      soldOutCount,
      hasQuotaCount,
      maxPrice,
      maxValidPrice,
      trafficCount: this.trafficSeq,
      hostCount: this.observedHosts.size,
      sessionDir: this.currentSessionDir,
      channelFilterStats: { ...this.channelFilterStats },
      gameWsConnected: this.gameWsConnected,
      gameWsLastFrameAt: this.gameWsLastFrameAt,
    };
  }

  getKnownHostStatus({ authorName = '', price = null, shareUrl = '' } = {}) {
    const todayKey = this.#localDateKey(Date.now());
    const targetAuthor = String(authorName || '').trim();
    const targetUrl = String(shareUrl || '').trim();
    const hasPrice = price !== null && price !== undefined && price !== '';
    const targetPrice = hasPrice && Number.isFinite(Number(price)) ? Number(price) : null;

    let best = null;
    let bestTs = '';

    for (const r of this.records) {
      if (r.priceSource !== 'game_verified') continue;
      if (r.remainingQuota === null || r.remainingQuota === undefined) continue;
      const rTs = r.lastSeenAt || r.capturedAt || '';
      if (this.#localDateKey(rTs) !== todayKey) continue;

      const byUrl = Boolean(targetUrl && r.shareUrl && r.shareUrl === targetUrl);
      const rAuthor = String(r.authorName || '').trim();
      const byAuthor = Boolean(
        targetAuthor &&
          rAuthor &&
          rAuthor === targetAuthor &&
          (targetPrice !== null ? r.price === targetPrice : targetAuthor.length >= 3),
      );
      if (!byUrl && !byAuthor) continue;

      if (!best || rTs > bestTs) {
        best = r;
        bestTs = rTs;
      }
    }

    if (best) {
      return {
        gid: best.gid,
        authorName: best.authorName || targetAuthor,
        price: best.price,
        remainingQuota: best.remainingQuota,
        lastSeenAt: bestTs,
      };
    }

    if (targetAuthor && targetPrice !== null) {
      const mem = this.knownSoldOutByAuthorPrice.get(`${targetAuthor}|${targetPrice}`);
      if (mem && mem.dateKey === todayKey) {
        return {
          gid: mem.gid || '',
          authorName: mem.authorName,
          price: mem.price,
          remainingQuota: 0,
          lastSeenAt: mem.lastSeenAt,
        };
      }
    }

    return null;
  }

  queryRecords(filters = {}) {
    const {
      bucket = 'all',
      minPrice = null,
      maxPrice = null,
      limit = null,
      page = 1,
      pageSize = 0,
      sort = 'price_desc',
      dedupMode = 'gid_best_price',
      onlyComplete = false,
      onlyActivityMatch = false,
      onlyHasQuota = false,
      quotaFilter = 'all',
      minQuota = null,
      keyword = '',
      timeRange = 'all',
    } = filters;

    const now = Date.now();
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();

    let list = [...this.records];

    if (bucket === 'valid') {
      list = list.filter((r) => isExportableCredential(r));
    } else if (bucket === 'short_link') {
      list = list.filter((r) => !isExportableCredential(r));
    }

    if (onlyComplete) {
      list = list.filter((r) => Boolean(r.gid && r.ark_token));
    }
    if (onlyActivityMatch) {
      list = list.filter((r) => Boolean(r.activityMatched));
    }
    if (timeRange === 'today') {
      list = list.filter((r) => Date.parse(r.lastSeenAt || r.capturedAt || 0) >= todayMs);
    } else if (timeRange === '1h') {
      list = list.filter((r) => now - Date.parse(r.lastSeenAt || r.capturedAt || 0) <= 3600_000);
    }

    if (keyword && String(keyword).trim()) {
      const kw = String(keyword).trim().toLowerCase();
      list = list.filter((r) =>
        [r.gid, r.ark_token, r.authorName, r.title, r.desc, r.postText, r.shareUrl, r.sourceHost, r.groupId]
          .filter(Boolean)
          .some((field) => String(field).toLowerCase().includes(kw)),
      );
    }

    // Deduplication runs BEFORE price/quota filters so stale entries for the same GID never resurrect
    if (dedupMode === 'gid_best_price') {
      const byKey = new Map();
      for (const r of list) {
        const groupKey = r.gid ? `gid:${r.gid}` : r.shareUrl ? `url:${r.shareUrl}` : `id:${r.id}`;
        const prev = byKey.get(groupKey);
        if (!prev) {
          byKey.set(groupKey, r);
          continue;
        }
        const prevComplete = Boolean(prev.gid && prev.ark_token);
        const curComplete = Boolean(r.gid && r.ark_token);
        if (curComplete !== prevComplete) {
          if (curComplete) byKey.set(groupKey, r);
          continue;
        }
        const prevVerified = prev.priceSource === 'game_verified';
        const curVerified = r.priceSource === 'game_verified';
        if (curVerified !== prevVerified) {
          if (curVerified) byKey.set(groupKey, r);
          continue;
        }
        const prevTs = prev.lastSeenAt || prev.capturedAt || '';
        const curTs = r.lastSeenAt || r.capturedAt || '';
        const prevPrice = prev.price ?? -1;
        const curPrice = r.price ?? -1;
        if (curVerified) {
          if (curTs > prevTs || (curTs === prevTs && curPrice > prevPrice)) {
            byKey.set(groupKey, r);
          }
        } else if (curPrice > prevPrice || (curPrice === prevPrice && curTs > prevTs)) {
          byKey.set(groupKey, r);
        }
      }
      list = [...byKey.values()];
    } else if (dedupMode === 'gid_token') {
      const byPair = new Map();
      for (const r of list) {
        const k = canonicalRecordKey(r);
        if (!byPair.has(k)) byPair.set(k, r);
      }
      list = [...byPair.values()];
    }

    const minNum = minPrice !== null && minPrice !== '' && Number.isFinite(Number(minPrice)) ? Number(minPrice) : null;
    const maxNum = maxPrice !== null && maxPrice !== '' && Number.isFinite(Number(maxPrice)) ? Number(maxPrice) : null;
    if (minNum !== null) {
      list = list.filter((r) => r.price !== null && r.price !== undefined && r.price >= minNum);
    }
    if (maxNum !== null) {
      list = list.filter((r) => r.price !== null && r.price !== undefined && r.price <= maxNum);
    }

    const effectiveQuotaFilter = quotaFilter && quotaFilter !== 'all' ? quotaFilter : onlyHasQuota ? 'has_quota' : 'all';
    if (effectiveQuotaFilter === 'has_quota') {
      list = list.filter((r) => r.remainingQuota === null || r.remainingQuota === undefined || r.remainingQuota > 0);
    } else if (effectiveQuotaFilter === 'verified_has_quota') {
      list = list.filter((r) => r.remainingQuota !== null && r.remainingQuota !== undefined && r.remainingQuota > 0);
    } else if (effectiveQuotaFilter === 'sold_out') {
      list = list.filter((r) => r.remainingQuota === 0);
    }

    const minQuotaNum =
      minQuota !== null && minQuota !== '' && Number.isFinite(Number(minQuota)) && Number(minQuota) > 0
        ? Math.floor(Number(minQuota))
        : null;
    if (minQuotaNum !== null) {
      list = list.filter(
        (r) => r.remainingQuota !== null && r.remainingQuota !== undefined && r.remainingQuota >= minQuotaNum,
      );
    }

    // Sort
    list.sort((a, b) => {
      const ta = a.lastSeenAt || a.capturedAt || '';
      const tb = b.lastSeenAt || b.capturedAt || '';
      if (sort === 'price_desc') {
        const pa = a.price ?? -1;
        const pb = b.price ?? -1;
        if (pb !== pa) return pb - pa;
        return tb.localeCompare(ta);
      }
      if (sort === 'price_asc') {
        const pa = a.price ?? Number.MAX_SAFE_INTEGER;
        const pb = b.price ?? Number.MAX_SAFE_INTEGER;
        if (pa !== pb) return pa - pb;
        return tb.localeCompare(ta);
      }
      if (sort === 'quota_desc') {
        const qa = a.remainingQuota ?? -1;
        const qb = b.remainingQuota ?? -1;
        if (qb !== qa) return qb - qa;
        const pa = a.price ?? -1;
        const pb = b.price ?? -1;
        if (pb !== pa) return pb - pa;
        return tb.localeCompare(ta);
      }
      if (sort === 'time_asc') {
        return ta.localeCompare(tb);
      }
      return tb.localeCompare(ta);
    });

    const totalBeforeLimit = list.length;
    const limitNum = limit !== null && limit !== '' && Number(limit) > 0 ? Math.floor(Number(limit)) : null;
    const limitedList = limitNum ? list.slice(0, limitNum) : list;
    const total = limitedList.length;

    const rawPageSize = Number(pageSize);
    const parsedPageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(500, Math.floor(rawPageSize)) : 0;
    const totalPages = parsedPageSize > 0 ? Math.max(1, Math.ceil(total / parsedPageSize)) : 1;
    const rawPage = Number(page);
    const safePage = parsedPageSize > 0 && Number.isFinite(rawPage) && rawPage >= 1
      ? Math.min(Math.floor(rawPage), totalPages)
      : 1;
    const items = parsedPageSize > 0
      ? limitedList.slice((safePage - 1) * parsedPageSize, safePage * parsedPageSize)
      : limitedList;

    let filteredMaxPrice = null;
    for (const r of limitedList) {
      if (r.price !== null && r.price !== undefined) {
        if (filteredMaxPrice === null || r.price > filteredMaxPrice) filteredMaxPrice = r.price;
      }
    }

    return {
      items,
      total,
      page: safePage,
      pageSize: parsedPageSize || total,
      totalPages,
      totalBeforeLimit,
      stats: {
        ...this.getStats(),
        matchedCount: total,
        exportedCount: items.length,
        filteredMaxPrice,
      },
    };
  }

  async markRecordQuota(id, remainingQuota = 0) {
    const rec = this.records.find((r) => r.id === id);
    if (!rec) return false;
    const q = Math.max(0, Math.floor(Number(remainingQuota) || 0));
    const nowTs = new Date().toISOString();
    let updatedCount = 0;

    if (rec.gid) {
      updatedCount = this.#applyQuotaUpdate({ gid: rec.gid, remainingQuota: q, capturedAt: nowTs });
    } else {
      const idx = this.records.indexOf(rec);
      const updated = {
        ...rec,
        remainingQuota: q,
        lastSeenAt: nowTs,
      };
      if (idx >= 0) this.records[idx] = updated;
      this.recordsByKey.set(canonicalRecordKey(updated), updated);
      this.#rememberKnownSoldOut(updated);
      updatedCount = 1;
    }

    await this.flushRecords();
    this.emit('record', { addedCount: 0, updatedCount: Math.max(1, updatedCount), stats: this.getStats() });
    return true;
  }

  async clearSoldOutRecords() {
    const before = this.records.length;
    for (const r of this.records) {
      if (r.remainingQuota === 0) {
        this.#rememberKnownSoldOut(r);
      }
    }
    this.records = this.records.filter((r) => r.remainingQuota !== 0);
    this.recordsByKey.clear();
    for (const rec of this.records) {
      this.recordsByKey.set(canonicalRecordKey(rec), rec);
    }
    const removedCount = before - this.records.length;
    await this.flushRecords();
    if (removedCount > 0) {
      this.emit('record', { addedCount: 0, updatedCount: 0, stats: this.getStats() });
    }
    return { removedCount };
  }

  async deleteRecord(id) {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    this.recordsByKey.clear();
    for (const rec of this.records) {
      this.recordsByKey.set(canonicalRecordKey(rec), rec);
    }
    await this.flushRecords();
    const removed = before - this.records.length;
    if (removed > 0) {
      this.emit('record', { addedCount: 0, updatedCount: 0, stats: this.getStats() });
    }
    return removed > 0;
  }

  async clearRecords() {
    this.records = [];
    this.recordsByKey.clear();
    this.knownSoldOutByGid.clear();
    this.knownSoldOutByAuthorPrice.clear();
    await this.flushRecords();
    this.emit('cleared', { stats: this.getStats() });
  }

  async saveExportFile(filename, text) {
    await fs.mkdir(this.exportsRoot, { recursive: true });
    const safeName = path.basename(filename || `qq-channel-shares-${Date.now()}.txt`).replace(/[<>:"/\\|?*]/g, '_');
    const outPath = path.join(this.exportsRoot, safeName);
    await fs.writeFile(outPath, text, 'utf8');
    return outPath;
  }
}
