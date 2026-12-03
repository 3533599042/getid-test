import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AutoClicker, WindowsUiDriver } from '../src/auto-clicker.js';

function createHarness({ refresh, clickMode = 'background', stopOnRefresh = false, feedLoadTimeoutMs = 40 } = {}) {
  const listeners = new Set();
  const store = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(event, data) {
      for (const listener of [...listeners]) listener(event, data);
    },
  };
  const cards = Array.from({ length: 5 }, (_, index) => ({
    key: `card-${index}`, x: 100, y: 100 + index * 80, price: 500,
  }));
  const statuses = [];
  const refreshCalls = [];
  let clicker;
  const driver = {
    async listWindows() { return { windows: [{ hwnd: 123, title: 'QQ经典牧场' }] }; },
    async scanCards() { return { cards }; },
    async clickCard() {
      store.emit('game_result', { gid: 'sold-out', price: 500, remainingQuota: 0 });
    },
    async refreshChannel(hwnd, mode) {
      refreshCalls.push({ hwnd, mode });
      return refresh?.({ store, clicker, refreshCalls });
    },
    async dispose() {},
  };
  clicker = new AutoClicker({
    store, driver,
    onStatus(status) {
      statuses.push(status);
      if (stopOnRefresh && status.refreshCount === 1 && status.phase === 'running') clicker.stop();
    },
  });
  // Keep production normalization, but use short waits with a deterministic fake UI.
  const normalizeConfig = clicker.normalizeConfig.bind(clicker);
  clicker.normalizeConfig = (raw) => ({
    ...normalizeConfig(raw), delayBetweenMs: 0, refreshSettleMs: 20, feedLoadTimeoutMs,
  });
  return {
    store, clicker, statuses, refreshCalls, listeners,
    async run() {
      await clicker.start({ autoRefreshChannel: true, clickMode });
      await clicker.runPromise;
      return clicker.getStatus();
    },
  };
}

test('refresh driver forwards the selected click mode and target window', async () => {
  const driver = new WindowsUiDriver();
  driver.send = async (payload, timeoutMs) => {
    assert.deepEqual(payload, { cmd: 'refresh_channel', hwnd: 123, mode: 'foreground' });
    assert.equal(timeoutMs, 30_000);
    return { ok: true, target: '全部' };
  };
  assert.equal((await driver.refreshChannel('123', 'foreground')).target, '全部');
});

test('fast feed response during the click is captured and counted exactly once', async () => {
  const harness = createHarness({
    clickMode: 'foreground', stopOnRefresh: true,
    refresh({ store, clicker }) {
      assert.equal(clicker.getStatus().refreshCount, 0);
      store.emit('feed_loading', { active: true, isFirstPage: true });
      store.emit('feed_loaded', { active: false, isFirstPage: true, success: true, matchedCount: 5 });
    },
  });
  const result = await harness.run();
  assert.equal(result.refreshCount, 1);
  assert.deepEqual(harness.refreshCalls, [{ hwnd: 123, mode: 'foreground' }]);
  assert.equal(harness.listeners.size, 0);
});

test('a failed feed response never increments the success count', async () => {
  const harness = createHarness({
    refresh({ store }) {
      store.emit('feed_loading', { active: true, isFirstPage: true });
      store.emit('feed_loaded', { active: false, isFirstPage: true, success: false });
    },
  });
  const result = await harness.run();
  assert.equal(result.phase, 'error');
  assert.equal(result.refreshCount, 0);
  assert.equal(harness.listeners.size, 0);
});

test('a stale completion without a new request does not report refresh success', async () => {
  const harness = createHarness({
    refresh({ store }) { store.emit('feed_loaded', { active: false, isFirstPage: true, success: true }); },
  });
  const result = await harness.run();
  assert.equal(result.phase, 'error');
  assert.equal(result.refreshCount, 0);
  assert.equal(harness.listeners.size, 0);
});

test('a missing refresh control surfaces its error and removes the load listener', async () => {
  const harness = createHarness({
    refresh() { throw new Error('未找到频道列表顶部“全部”控件'); },
  });
  const result = await harness.run();
  assert.equal(result.phase, 'error');
  assert.match(result.warning, /全部/);
  assert.equal(result.refreshCount, 0);
  assert.equal(harness.listeners.size, 0);
});

test('pagination responses alone never count as a successful refresh', async () => {
  const harness = createHarness({
    refresh({ store }) {
      store.emit('feed_loading', { active: true, isFirstPage: false });
      store.emit('feed_loaded', { active: false, isFirstPage: false, success: true });
    },
  });
  const result = await harness.run();
  assert.equal(result.phase, 'error');
  assert.equal(result.refreshCount, 0);
  assert.equal(harness.listeners.size, 0);
});

test('a completed first page confirms refresh while an unrelated page remains active', async () => {
  const harness = createHarness({
    stopOnRefresh: true,
    refresh({ store }) {
      store.emit('feed_loading', { active: true, isFirstPage: true });
      store.emit('feed_loading', { active: true, isFirstPage: false });
      store.emit('feed_loaded', { active: true, isFirstPage: true, success: true });
    },
  });
  const result = await harness.run();
  assert.equal(result.refreshCount, 1);
  assert.equal(harness.listeners.size, 0);
});

test('stopping during a refresh keeps the count unchanged and removes the listener', async () => {
  const harness = createHarness({
    refresh({ clicker }) { clicker.stop(); },
  });
  const result = await harness.run();
  assert.equal(result.phase, 'stopped');
  assert.equal(result.refreshCount, 0);
  assert.equal(harness.listeners.size, 0);
});
