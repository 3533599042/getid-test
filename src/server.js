import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CertificateManager } from './certs.js';
import { AutoClicker } from './auto-clicker.js';
import {
  ChannelFeedPrefetcher,
  extractFeedRequestMeta,
  filterAndAutoPageChannelFeeds,
  filterChannelFeedJson,
  isChannelFeedRequest,
  isChannelFeedResponse,
} from './channel-filter.js';
import { OneBotConnector, parseOneBotEvent } from './onebot.js';
import { formatRecordsForExport } from './parser.js';
import { LocalMitmProxy } from './proxy.js';
import { Store } from './store.js';
import { SystemProxyManager } from './system-proxy.js';
import { openUrlInBrowser } from './windows.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new Error('请求体过大');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

function parseFiltersFromSearchParams(sp) {
  const boolParam = (name) => sp.get(name) === '1' || sp.get(name) === 'true';
  return {
    bucket: sp.get('bucket') || 'all',
    minPrice: sp.get('minPrice'),
    maxPrice: sp.get('maxPrice'),
    limit: sp.get('limit'),
    page: sp.get('page'),
    pageSize: sp.get('pageSize'),
    sort: sp.get('sort') || 'price_desc',
    dedupMode: sp.get('dedupMode') || 'gid_best_price',
    onlyComplete: boolParam('onlyComplete'),
    onlyActivityMatch: boolParam('onlyActivityMatch'),
    onlyHasQuota: boolParam('onlyHasQuota'),
    quotaFilter: sp.get('quotaFilter') || 'all',
    minQuota: sp.get('minQuota'),
    keyword: sp.get('keyword') || '',
    timeRange: sp.get('timeRange') || 'all',
  };
}

/**
 * Create the local dashboard + API server wired to Store, SystemProxyManager,
 * CertificateManager, and LocalMitmProxy.
 */
export async function createAppServer(options = {}) {
  const dataDir = options.dataDir || path.join(PROJECT_ROOT, 'data');
  const publicDir = options.publicDir || path.join(PROJECT_ROOT, 'public');

  const store = new Store(dataDir, { tsdkDecryptor: options.tsdkDecryptor });
  await store.init();
  await store.initCrypto().catch(() => {});

  const certManager = options.certManager || new CertificateManager(dataDir);
  const systemProxy = options.systemProxy || new SystemProxyManager(dataDir);

  let startupWarning = null;
  if (!options.skipRecovery) {
    try {
      const recoveredProxy = await systemProxy.recoverStale();
      const recoveredCert = await certManager.recoverStale();
      if (recoveredProxy || recoveredCert) {
        startupWarning = '已自动恢复上次异常退出残留的系统代理与临时证书设置。';
      }
    } catch (error) {
      startupWarning = `上次异常退出后的网络恢复未完全成功: ${error.message}`;
    }
  }

  let captureStatus = {
    phase: 'idle',
    title: '待启动',
    detail: '点击“启动抓包监听”，再打开或刷新 QQ 频道【蜜薯售卖】板块并滚动。',
    proxyPort: null,
    sessionDir: null,
    lastError: null,
  };

  let activeProxy = null;
  let transitioning = false;

  const oneBotConnector = new OneBotConnector({
    getSettings: () => store.getSettings(),
    onRecords: (records) => store.ingestParsedRecords(records),
    onStatus: (status) => store.emit('onebot', status),
  });

  const feedPrefetcher = new ChannelFeedPrefetcher();
  let activeFeedLoads = 0;

  const autoClicker = new AutoClicker({
    store,
    driver: options.autoClickerDriver || null,
    isFeedLoading: () => activeFeedLoads > 0,
    onStatus: (status) => store.emit('auto_click', status),
  });

  const setStatus = (next) => {
    captureStatus = { ...captureStatus, ...next };
    store.emit('status', captureStatus);
  };

  async function startCapture() {
    if (transitioning) throw new Error('正在切换代理状态，请稍候');
    if (activeProxy) return captureStatus;
    transitioning = true;
    const settings = store.getSettings();
    try {
      setStatus({
        phase: 'preparing',
        title: '正在启动代理与证书',
        detail: `准备端口 ${settings.proxyPort} 与本地信任证书...`,
        lastError: null,
      });

      await certManager.prepare({ persistentCa: settings.persistentCa });
      await store.initCrypto().catch(() => {});
      const sessionDir = await store.startSession();

      const proxy = new LocalMitmProxy({
        certManager,
        getSettings: () => store.getSettings(),
        onHostSeen: (host, port, intercepted) => store.recordHostSeen(host, port, intercepted),
        onTrafficCaptured: (entry) => {
          if (captureStatus.lastError && entry?.host === 'pd.qq.com' && Number(entry?.statusCode) === 200) {
            setStatus({ lastError: null });
          }
          store.recordTrafficAndParse(entry);
        },
        shouldAutoPageRequest: (info) => {
          if (!isChannelFeedRequest(info)) return false;
          const currentSettings = store.getSettings();
          const autoStatus = autoClicker.getStatus();
          return (
            (Boolean(currentSettings.channelFeedFilterEnabled) && Number(currentSettings.channelFeedMinPrice) > 0) ||
            (autoStatus.phase === 'running' && autoStatus.autoRefreshChannel)
          );
        },
        handleAutoPageRequest: async ({ host, port, method, path: reqPath, headers, reqBody, fetchUpstream }) => {
          const requestMeta = extractFeedRequestMeta(reqPath, reqBody);
          const isFirstPage = requestMeta !== null && !requestMeta.cursor;
          activeFeedLoads += 1;
          store.emit('feed_loading', { active: true, isFirstPage });
          let res = null;
          try {
            const curSettings = store.getSettings();
            const getHostStatus = (info) => store.getKnownHostStatus(info);
            const onRawPage = ({ path: rawPath, statusCode, headers: rawHeaders, decodedBuf }) => {
              store.recordTrafficAndParse({
                host,
                port,
                method,
                path: rawPath,
                statusCode,
                contentType: String(rawHeaders?.['content-type'] || ''),
                headers: rawHeaders || {},
                bodyBuffer: decodedBuf,
                sourceType: 'https',
              });
            };

            const shouldFilter = Boolean(curSettings.channelFeedFilterEnabled) && Number(curSettings.channelFeedMinPrice) > 0;
            if (shouldFilter) {
              res = await feedPrefetcher.consumeIfMatched({
                reqPath,
                reqBody,
                settings: curSettings,
                getHostStatus,
              });
            } else {
              feedPrefetcher.cancelAll();
            }

            const isAutoRunning = autoClicker.getStatus().phase === 'running';
            if (!res) {
              res = await filterAndAutoPageChannelFeeds({
                reqPath,
                reqHeaders: headers,
                reqBody,
                settings: curSettings,
                fetchUpstream,
                getHostStatus,
                onRawPage,
                targetMatches: isAutoRunning ? 12 : 8,
                maxExtraPages: isAutoRunning ? 18 : 12,
                maxScanDurationMs: isAutoRunning ? 9000 : 8000,
              });
              if (!res.passthrough && res.stats) {
                store.recordChannelFilterStat(res.stats);
              }
            }

            if (res && !res.passthrough && !res.isFinish && res.endCursor && curSettings.channelFeedFilterEnabled) {
              feedPrefetcher.schedulePrefetch({
                reqPath,
                reqHeaders: headers,
                reqBody,
                startCursor: res.endCursor,
                startToken: res.token,
                forceCursorKey: res.cursorKey || '',
                settings: curSettings,
                fetchUpstream,
                onRawPage,
                onStats: (s) => {
                  if (s) store.recordChannelFilterStat(s);
                },
                getHostStatus,
                targetMatches: isAutoRunning ? 14 : 10,
                maxExtraPages: isAutoRunning ? 18 : 12,
                maxScanDurationMs: 15000,
                pacingMs: 150,
              });
            }

            if (captureStatus.lastError && host === 'pd.qq.com' && res && (!res.passthrough || Number(res.response?.statusCode) === 200)) {
              setStatus({ lastError: null });
            }

            return res;
          } finally {
            activeFeedLoads = Math.max(0, activeFeedLoads - 1);
            store.emit('feed_loaded', {
              active: activeFeedLoads > 0,
              isFirstPage,
              success: res?.feedLoadSuccess === true,
              matchedCount: res?.stats?.matchedCount ?? 0,
              keptCount: res?.stats?.keptCount ?? 0,
              pagesScanned: res?.stats?.pagesScanned ?? 0,
              isFinish: Boolean(res?.isFinish),
              fromPrefetch: Boolean(res?.stats?.fromPrefetch),
            });
          }
        },
        shouldTransformResponse: (info) =>
          Boolean(store.getSettings().channelFeedFilterEnabled) && isChannelFeedResponse(info),
        transformResponse: (decodedBuf) => {
          const filtered = filterChannelFeedJson(decodedBuf, store.getSettings(), {
            getHostStatus: (info) => store.getKnownHostStatus(info),
          });
          if (!filtered) return null;
          store.recordChannelFilterStat(filtered);
          return filtered.buffer;
        },
        onError: (message) => {
          setStatus({ lastError: message });
        },
      });

      const boundPort = await proxy.start(settings.proxyPort);
      activeProxy = proxy;

      try {
        await systemProxy.enable(boundPort);
      } catch (proxyError) {
        await proxy.stop().catch(() => {});
        activeProxy = null;
        await store.endSession().catch(() => {});
        await certManager.cleanup({ removePersistent: false }).catch(() => {});
        throw proxyError;
      }

      setStatus({
        phase: 'listening',
        title: '正在监听 QQ 频道分享流量',
        detail: `系统代理 127.0.0.1:${boundPort} 已开启，请在 QQ 中滚动浏览【蜜薯售卖】或分享卡片。`,
        proxyPort: boundPort,
        sessionDir,
        lastError: null,
      });
      return captureStatus;
    } catch (error) {
      setStatus({
        phase: 'error',
        title: '启动抓包失败',
        detail: error.message,
        lastError: error.message,
      });
      throw error;
    } finally {
      transitioning = false;
    }
  }

  async function stopCapture() {
    if (transitioning) throw new Error('正在切换代理状态，请稍候');
    transitioning = true;
    try {
      feedPrefetcher.cancelAll();
      if (activeProxy) {
        await activeProxy.stop().catch(() => {});
        activeProxy = null;
      }
      await store.endSession().catch(() => {});
      await systemProxy.restore();
      await certManager.cleanup({ removePersistent: false });
      setStatus({
        phase: 'idle',
        title: '已停止抓包',
        detail: '系统代理已恢复，临时根证书已静默移除。',
        proxyPort: null,
      });
      return captureStatus;
    } catch (error) {
      setStatus({
        phase: 'error',
        title: '停止或恢复网络异常',
        detail: error.message,
        lastError: error.message,
      });
      throw error;
    } finally {
      transitioning = false;
    }
  }

  async function cleanupNetwork(removePersistent = true) {
    feedPrefetcher.cancelAll();
    if (activeProxy) {
      await activeProxy.stop().catch(() => {});
      activeProxy = null;
    }
    await store.endSession().catch(() => {});
    await systemProxy.restore();
    await certManager.cleanup({ removePersistent });
    setStatus({
      phase: 'idle',
      title: '网络已清理',
      detail: '系统代理已恢复，本地根证书已彻底移除。',
      proxyPort: null,
      lastError: null,
    });
    return captureStatus;
  }

  const sseClients = new Set();
  const INTERNAL_STORE_EVENTS = new Set(['game_click', 'game_visit', 'game_result', 'feed_loading', 'feed_loaded']);
  const unsubscribeStore = store.subscribe((event, data) => {
    if (INTERNAL_STORE_EVENTS.has(event)) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15_000);
  heartbeat.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname === '/api/bootstrap' && req.method === 'GET') {
        return sendJson(res, 200, {
          settings: store.getSettings(),
          status: captureStatus,
          onebotStatus: oneBotConnector.getStatus(),
          autoClickStatus: autoClicker.getStatus(),
          cryptoStatus: store.getCryptoStatus(),
          startupWarning,
          stats: store.getStats(),
          hosts: store.getObservedHosts(),
          traffic: store.getTrafficList(),
        });
      }

      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: status\ndata: ${JSON.stringify(captureStatus)}\n\n`);
        res.write(`event: onebot\ndata: ${JSON.stringify(oneBotConnector.getStatus())}\n\n`);
        res.write(`event: auto_click\ndata: ${JSON.stringify(autoClicker.getStatus())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (pathname === '/api/capture/start' && req.method === 'POST') {
        const status = await startCapture();
        return sendJson(res, 200, { ok: true, status });
      }

      if (pathname === '/api/capture/stop' && req.method === 'POST') {
        const status = await stopCapture();
        return sendJson(res, 200, { ok: true, status });
      }

      if (pathname === '/api/network/cleanup' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const status = await cleanupNetwork(body.removePersistent !== false);
        return sendJson(res, 200, { ok: true, status });
      }

      if (pathname === '/api/records' && req.method === 'GET') {
        const filters = parseFiltersFromSearchParams(url.searchParams);
        return sendJson(res, 200, store.queryRecords(filters));
      }

      if (pathname.startsWith('/api/records/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/records/'.length));
        const deleted = await store.deleteRecord(id);
        return sendJson(res, 200, { ok: deleted, stats: store.getStats() });
      }

      if (pathname === '/api/records/clear' && req.method === 'POST') {
        await store.clearRecords();
        return sendJson(res, 200, { ok: true, stats: store.getStats() });
      }

      if (pathname === '/api/records/clear-sold-out' && req.method === 'POST') {
        const result = await store.clearSoldOutRecords();
        return sendJson(res, 200, { ok: true, ...result, stats: store.getStats() });
      }

      const markSoldOutMatch = pathname.match(/^\/api\/records\/([^/]+)\/mark-sold-out$/);
      if (markSoldOutMatch && req.method === 'POST') {
        const id = decodeURIComponent(markSoldOutMatch[1]);
        const updated = await store.markRecordQuota(id, 0);
        return sendJson(res, 200, { ok: updated, stats: store.getStats() });
      }

      if (pathname === '/api/export' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const exportFilters = {
          ...(body.filters || {}),
          bucket: body.filters?.bucket || 'valid',
          page: 1,
          pageSize: 0,
        };
        const queryResult = store.queryRecords(exportFilters);
        const filterParts = [];
        if (exportFilters.minPrice) filterParts.push(`收购价>=${exportFilters.minPrice}`);
        if (exportFilters.maxPrice) filterParts.push(`收购价<=${exportFilters.maxPrice}`);
        if (exportFilters.quotaFilter === 'has_quota') filterParts.push('隐藏已满');
        else if (exportFilters.quotaFilter === 'verified_has_quota') filterParts.push('仅实测有余量');
        else if (exportFilters.quotaFilter === 'sold_out') filterParts.push('仅已满(0)');
        if (exportFilters.minQuota) filterParts.push(`余量>=${exportFilters.minQuota}`);
        if (exportFilters.limit) filterParts.push(`前${exportFilters.limit}条`);
        const formatted = formatRecordsForExport(queryResult.items, {
          format: body.format || 'credential',
          includeComments: Boolean(body.includeComments),
          includeHeader: body.includeHeader !== false,
          fallbackWhenIncomplete: Boolean(body.fallbackWhenIncomplete),
          allowShortLinks: Boolean(body.allowShortLinks),
          filterSummary: filterParts.join(' '),
        });
        let savedPath = null;
        if (body.saveToDisk) {
          const filename = body.filename || `qq-channel-shares-${Date.now()}.txt`;
          savedPath = await store.saveExportFile(filename, formatted.text);
        }
        return sendJson(res, 200, {
          ok: true,
          text: formatted.text,
          count: formatted.count,
          totalMatched: queryResult.totalBeforeLimit,
          savedPath,
        });
      }

      if (pathname === '/api/onebot/connect' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const patch = {};
        if (body.wsUrl !== undefined) patch.onebotWsUrl = body.wsUrl;
        if (body.token !== undefined) patch.onebotToken = body.token;
        if (body.groupIds !== undefined) patch.onebotGroupIds = body.groupIds;
        if (Object.keys(patch).length > 0) {
          await store.saveSettings(patch);
        }
        const status = oneBotConnector.connect(body.wsUrl, body.token);
        return sendJson(res, 200, { ok: true, status, settings: store.getSettings() });
      }

      if (pathname === '/api/onebot/disconnect' && req.method === 'POST') {
        const status = oneBotConnector.disconnect();
        return sendJson(res, 200, { ok: true, status });
      }

      if (pathname === '/api/onebot/event' && req.method === 'POST') {
        const event = await readJsonBody(req);
        const settings = store.getSettings();
        const records = parseOneBotEvent(event, {
          customPriceRegex: settings.customPriceRegex,
          activityKeywords: settings.activityKeywords,
          onebotGroupIds: settings.onebotGroupIds,
        });
        const ingestRes = store.ingestParsedRecords(records);
        return sendJson(res, 200, {
          ok: true,
          parsedCount: records.length,
          ...ingestRes,
          stats: store.getStats(),
        });
      }

      if (pathname === '/api/import' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const content = String(body.content || '');
        if (!content.trim()) {
          return sendJson(res, 400, { ok: false, error: '导入内容不能为空' });
        }
        const result = await store.importText(content, {
          host: body.filename || 'manual-import',
          path: body.filename ? `/${body.filename}` : '/manual',
          sourceType: 'manual_import',
        });
        return sendJson(res, 200, { ok: true, ...result, stats: store.getStats() });
      }

      if (pathname === '/api/import-capture-dir' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const dirPath = String(body.dirPath || '').trim();
        if (!dirPath) {
          return sendJson(res, 400, { ok: false, error: '抓包目录路径不能为空' });
        }
        const result = await store.importProtocolCaptureDir(dirPath);
        return sendJson(res, 200, {
          ok: true,
          ...result,
          cryptoStatus: store.getCryptoStatus(),
          stats: store.getStats(),
        });
      }

      if (pathname === '/api/reparse' && req.method === 'POST') {
        const result = await store.reparseAll();
        return sendJson(res, 200, { ok: true, ...result, cryptoStatus: store.getCryptoStatus(), stats: store.getStats() });
      }

      if (pathname === '/api/traffic' && req.method === 'GET') {
        return sendJson(res, 200, { items: store.getTrafficList() });
      }

      if (pathname.startsWith('/api/traffic/') && req.method === 'GET') {
        const id = decodeURIComponent(pathname.slice('/api/traffic/'.length));
        const detail = store.getTrafficDetail(id);
        if (!detail) return sendJson(res, 404, { ok: false, error: '未找到该抓包记录' });
        return sendJson(res, 200, detail);
      }

      if (pathname === '/api/hosts' && req.method === 'GET') {
        return sendJson(res, 200, { hosts: store.getObservedHosts(), settings: store.getSettings() });
      }

      if (pathname === '/api/hosts/add' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const settings = await store.addHostPattern(body.host);
        return sendJson(res, 200, { ok: true, settings });
      }

      if (pathname === '/api/hosts/remove' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const settings = await store.removeHostPattern(body.host);
        return sendJson(res, 200, { ok: true, settings });
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        const prevPath = store.getSettings().tsdkWasmPath;
        const body = await readJsonBody(req);
        const settings = await store.saveSettings(body);
        if (
          body.channelFeedFilterEnabled !== undefined ||
          body.channelFeedMinPrice !== undefined ||
          body.channelFeedHideSoldOut !== undefined
        ) {
          feedPrefetcher.cancelAll();
        }
        if (body.tsdkWasmPath !== undefined && settings.tsdkWasmPath !== prevPath) {
          await store.initCrypto().catch(() => {});
        }
        return sendJson(res, 200, { ok: true, settings, cryptoStatus: store.getCryptoStatus() });
      }

      if (pathname === '/api/auto-click/status' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, status: autoClicker.getStatus() });
      }

      if (pathname === '/api/auto-click/windows' && req.method === 'GET') {
        const result = await autoClicker.listWindows();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/auto-click/test' && req.method === 'POST') {
        if (!options.allowAutoClickWithoutCapture && captureStatus.phase !== 'listening') {
          return sendJson(res, 400, { ok: false, error: '请先点击右上角「启动代理监听」再测试点击' });
        }
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await autoClicker.testSingleClick(body);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/auto-click/start' && req.method === 'POST') {
        if (!options.allowAutoClickWithoutCapture && captureStatus.phase !== 'listening') {
          return sendJson(res, 400, { ok: false, error: '请先点击右上角「启动代理监听」再开始自动抓取' });
        }
        const body = await readJsonBody(req).catch(() => ({}));
        const status = await autoClicker.start(body);
        return sendJson(res, 200, { ok: true, status });
      }

      if (pathname === '/api/auto-click/stop' && req.method === 'POST') {
        const status = autoClicker.stop();
        return sendJson(res, 200, { ok: true, status });
      }

      // Static frontend serving
      if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(publicDir, relPath));
        if (!safePath.startsWith(path.normalize(publicDir))) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        if (existsSync(safePath)) {
          const stat = await fs.stat(safePath);
          if (stat.isFile()) {
            const ext = path.extname(safePath).toLowerCase();
            const content = await fs.readFile(safePath);
            res.writeHead(200, {
              'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
              'Cache-Control': 'no-store',
            });
            return res.end(content);
          }
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error.message || String(error) });
    }
  });

  const preferredUiPort = options.uiPort !== undefined ? options.uiPort : store.getSettings().uiPort;

  const actualUiPort = await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && preferredUiPort !== 0 && options.uiPort === undefined) {
        server.listen(0, '127.0.0.1', () => {
          resolve(server.address().port);
        });
      } else {
        reject(err);
      }
    });
    server.listen(preferredUiPort, '127.0.0.1', () => {
      resolve(server.address().port);
    });
  });

  async function shutdown() {
    clearInterval(heartbeat);
    feedPrefetcher.cancelAll();
    await autoClicker.dispose().catch(() => {});
    unsubscribeStore();
    oneBotConnector.disconnect();
    for (const res of sseClients) {
      try {
        res.end();
        res.socket?.destroy();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    server.closeAllConnections?.();
    const closeHttpPromise = Promise.race([
      new Promise((resolve) => server.close(() => resolve())),
      new Promise((resolve) => setTimeout(resolve, 800)),
    ]);
    if (activeProxy) {
      await activeProxy.stop().catch(() => {});
      activeProxy = null;
    }
    await store.endSession().catch(() => {});
    if (!options.skipRecovery) {
      await Promise.allSettled([
        systemProxy.restore(),
        certManager.cleanup({ removePersistent: false }),
      ]);
    }
    await closeHttpPromise;
  }

  return {
    server,
    port: actualUiPort,
    url: `http://127.0.0.1:${actualUiPort}`,
    store,
    certManager,
    systemProxy,
    autoClicker,
    startCapture,
    stopCapture,
    cleanupNetwork,
    shutdown,
  };
}

async function runCli() {
  const args = new Set(process.argv.slice(2));
  const dataDir = path.join(PROJECT_ROOT, 'data');

  if (args.has('--cleanup')) {
    const systemProxy = new SystemProxyManager(dataDir);
    const certManager = new CertificateManager(dataDir);
    const [proxyRes] = await Promise.allSettled([
      systemProxy.restore(),
      certManager.cleanup({ removePersistent: true }),
    ]);
    const restored = proxyRes.status === 'fulfilled' && Boolean(proxyRes.value);
    console.log(
      restored
        ? '已恢复系统代理备份并移除本地根证书。'
        : '未发现代理备份；已检查并清理本地根证书。',
    );
    return;
  }

  const app = await createAppServer({ dataDir });
  console.log(`QQ 频道分享卡片抓包助手已启动: ${app.url}`);
  console.log(`数据目录: ${dataDir}`);
  console.log('按 Ctrl+C 停止并自动恢复系统代理与临时证书。');

  if (!args.has('--no-open')) {
    openUrlInBrowser(app.url);
  }

  let shuttingDown = false;
  const handleExit = async () => {
    if (shuttingDown) {
      console.log('\n强制退出...');
      process.exit(1);
    }
    shuttingDown = true;
    console.log('\n正在停止服务并恢复网络设置...');
    const forceTimer = setTimeout(() => {
      console.error('停止超时，已强制退出。');
      process.exit(0);
    }, 8000);
    forceTimer.unref();
    try {
      await app.shutdown();
      console.log('已停止服务并恢复网络设置。');
    } catch (error) {
      console.error('退出清理出现异常:', error?.message || error);
    }
    clearTimeout(forceTimer);
    process.exit(0);
  };

  process.on('SIGINT', handleExit);
  process.on('SIGTERM', handleExit);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  runCli().catch((error) => {
    console.error('启动失败:', error);
    process.exit(1);
  });
}
