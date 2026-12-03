import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ChannelFeedPrefetcher, filterAndAutoPageChannelFeeds } from '../src/channel-filter.js';
import { LocalMitmProxy } from '../src/proxy.js';
import { createAppServer } from '../src/server.js';

const reqPath = '/GetGuildFeeds';
const reqBody = Buffer.from(JSON.stringify({ channelId: 'test', feedAttchInfo: '' }));
const filterSettings = { channelFeedFilterEnabled: true, channelFeedMinPrice: 400 };

function feedResponse(data, { statusCode = 200, contentType = 'application/json' } = {}) {
  const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
  return { statusCode, headers: { 'content-type': contentType }, rawBuf: body, decodedBuf: body };
}

function filterResponse(response, settings = filterSettings) {
  return filterAndAutoPageChannelFeeds({
    reqPath, reqBody, reqHeaders: {}, settings,
    fetchUpstream: async () => response,
  });
}

test('an empty channel list is a valid refresh response', async () => {
  const response = feedResponse({ data: { vecFeed: [], isFinish: true } });
  const result = await filterResponse(response);
  assert.equal(result.passthrough, true);
  assert.equal(result.response, response);
  assert.equal(result.feedLoadSuccess, true);
  assert.equal(result.isFinish, true);
});

test('disabled filtering preserves the response and still confirms channel loading', async () => {
  const response = feedResponse({ data: { vecFeed: [{ id: 'test' }], isFinish: true } });
  const result = await filterResponse(response, { ...filterSettings, channelFeedFilterEnabled: false });
  assert.equal(result.passthrough, true);
  assert.equal(result.response, response);
  assert.equal(result.feedLoadSuccess, true);
});

test('a zero filter price still permits a successful unfiltered refresh', async () => {
  const response = feedResponse({ data: { vecFeed: [], isFinish: false } });
  const result = await filterResponse(response, { ...filterSettings, channelFeedMinPrice: 0 });
  assert.equal(result.feedLoadSuccess, true);
  assert.equal(result.isFinish, false);
});

test('filtered channel output also carries the successful load marker', async () => {
  const result = await filterResponse(feedResponse({ data: { vecFeed: [{ id: 'test' }], isFinish: true } }));
  assert.equal(result.passthrough, false);
  assert.equal(result.feedLoadSuccess, true);
  assert.ok(Array.isArray(JSON.parse(result.buffer.toString('utf8')).data.vecFeed));
});

test('HTTP errors, invalid JSON, and non-feed payloads do not confirm a refresh', async () => {
  const responses = [
    feedResponse({ data: { vecFeed: [] } }, { statusCode: 503 }),
    feedResponse('{not json}'),
    feedResponse({ message: 'upstream error' }),
    feedResponse({ data: { vecFeed: [] } }, { contentType: 'text/html' }),
  ];
  for (const response of responses) {
    assert.notEqual((await filterResponse(response)).feedLoadSuccess, true);
  }
});

test('a consumed prefetched page retains the successful load marker', async () => {
  const prefetcher = new ChannelFeedPrefetcher();
  try {
    prefetcher.schedulePrefetch({
      reqPath, reqBody, reqHeaders: {}, settings: filterSettings, startCursor: 'next-page',
      fetchUpstream: async () => feedResponse({ data: { vecFeed: [{ id: 'prefetched' }], isFinish: true } }),
    });
    const result = await prefetcher.consumeIfMatched({
      reqPath,
      reqBody: Buffer.from(JSON.stringify({ channelId: 'test', feedAttchInfo: 'next-page' })),
      settings: filterSettings,
    });
    assert.equal(result.feedLoadSuccess, true);
    assert.equal(result.stats.fromPrefetch, true);
  } finally {
    prefetcher.cancelAll();
  }
});

test('server observes refreshes without filtering and publishes accurate feed results', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'qq-refresh-test-'));
  let app;
  let proxy;
  t.mock.method(LocalMitmProxy.prototype, 'start', async function () {
    proxy = this;
    return 8910;
  });
  t.mock.method(LocalMitmProxy.prototype, 'stop', async () => {});
  try {
    app = await createAppServer({
      dataDir, uiPort: 0, skipRecovery: true,
      certManager: { prepare: async () => {}, cleanup: async () => {} },
      systemProxy: { enable: async () => {}, restore: async () => {} },
    });
    const bootstrap = await fetch(`${app.url}/api/bootstrap`);
    assert.equal(bootstrap.status, 200);
    assert.equal((await bootstrap.json()).autoClickStatus.refreshCount, 0);
    const page = await fetch(app.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /点击列表顶部的“全部”/);
    await app.startCapture();

    const info = { host: 'pd.qq.com', method: 'POST', path: reqPath };
    assert.equal(proxy.shouldAutoPageRequest(info), false);
    const autoStatus = { phase: 'running', autoRefreshChannel: true };
    t.mock.method(app.autoClicker, 'getStatus', () => autoStatus);
    assert.equal(proxy.shouldAutoPageRequest(info), true);
    assert.equal(proxy.shouldAutoPageRequest({ ...info, host: 'example.test' }), false);
    assert.equal(proxy.shouldAutoPageRequest({ ...info, method: 'GET' }), false);
    autoStatus.autoRefreshChannel = false;
    assert.equal(proxy.shouldAutoPageRequest(info), false);
    autoStatus.autoRefreshChannel = true;

    const events = [];
    const unsubscribe = app.store.subscribe((event, data) => {
      if (event === 'feed_loading' || event === 'feed_loaded') events.push({ event, data });
    });
    try {
      const response = feedResponse({ data: { vecFeed: [], isFinish: true } });
      const request = {
        host: info.host, port: 443, method: info.method, path: reqPath, reqBody, headers: {},
        fetchUpstream: async () => response,
      };
      const result = await proxy.handleAutoPageRequest(request);
      assert.equal(result.response, response);
      assert.deepEqual(events.map(({ event }) => event), ['feed_loading', 'feed_loaded']);
      assert.equal(events[0].data.isFirstPage, true);
      assert.equal(events[1].data.isFirstPage, true);
      assert.equal(events[1].data.success, true);
      assert.equal(events[1].data.isFinish, true);
      assert.equal(events[1].data.active, false);

      events.length = 0;
      await proxy.handleAutoPageRequest({
        ...request, reqBody: Buffer.from(JSON.stringify({ channelId: 'test', feedAttchInfo: 'page-2' })),
      });
      assert.equal(events[0].data.isFirstPage, false);
      assert.equal(events[1].data.isFirstPage, false);
      assert.equal(events[1].data.success, true);

      events.length = 0;
      await proxy.handleAutoPageRequest({
        ...request, fetchUpstream: async () => feedResponse({ message: 'failure' }, { statusCode: 503 }),
      });
      assert.equal(events.at(-1).data.success, false);
      assert.equal(events.at(-1).data.active, false);

      events.length = 0;
      await assert.rejects(proxy.handleAutoPageRequest({
        ...request, fetchUpstream: async () => { throw new Error('upstream unavailable'); },
      }), /upstream unavailable/);
      assert.equal(events.at(-1).data.success, false);
      assert.equal(events.at(-1).data.active, false);

      autoStatus.phase = 'idle';
      await app.store.saveSettings(filterSettings);
      assert.equal(proxy.shouldAutoPageRequest(info), true);
    } finally {
      unsubscribe();
    }
  } finally {
    if (app) await app.shutdown();
    const resolvedDataDir = path.resolve(dataDir);
    assert.equal(path.dirname(resolvedDataDir), path.resolve(os.tmpdir()));
    assert.match(path.basename(resolvedDataDir), /^qq-refresh-test-/);
    await rm(resolvedDataDir, { recursive: true, force: true });
  }
});
