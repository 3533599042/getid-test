import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT_PATH = path.join(__dirname, 'win-ui-worker.ps1');
const AUTO_REFRESH_BATCH_SIZE = 5;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function powershellPath() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * Persistent PowerShell STA worker wrapper for UIA inspection and background/foreground clicking.
 */
export class WindowsUiDriver {
  constructor(scriptPath = WORKER_SCRIPT_PATH) {
    this.scriptPath = scriptPath;
    this.proc = null;
    this.stdoutBuf = '';
    this.queue = Promise.resolve();
    this.pendingResolve = null;
    this.pendingReject = null;
    this.pendingTimer = null;
  }

  #ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    this.stdoutBuf = '';
    const child = spawn(
      powershellPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    this.proc = child;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.stdoutBuf += chunk;
      let idx;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line || !this.pendingResolve) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const resolve = this.pendingResolve;
        this.#clearPending();
        resolve(parsed);
      }
    });

    const onExit = (errMsg) => {
      if (this.proc === child) {
        this.proc = null;
      }
      if (this.pendingReject) {
        const reject = this.pendingReject;
        this.#clearPending();
        reject(new Error(errMsg));
      }
    };

    child.on('error', (err) => onExit(`UI 工作进程启动失败: ${err.message}`));
    child.on('exit', (code) => onExit(`UI 工作进程已退出 (code=${code})`));
  }

  #clearPending() {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.pendingResolve = null;
    this.pendingReject = null;
  }

  send(payload, timeoutMs = 15_000) {
    const task = this.queue.then(() => this.#sendOnce(payload, timeoutMs));
    this.queue = task.catch(() => {});
    return task;
  }

  #sendOnce(payload, timeoutMs) {
    this.#ensureStarted();
    return new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      this.pendingTimer = setTimeout(() => {
        const rj = this.pendingReject;
        this.#clearPending();
        this.dispose().catch(() => {});
        if (rj) rj(new Error(`UI 操作超时 (${payload.cmd})`));
      }, timeoutMs);

      try {
        this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch (err) {
        this.#clearPending();
        reject(new Error(`写入 UI 工作进程失败: ${err.message}`));
      }
    });
  }

  async listWindows() {
    const res = await this.send({ cmd: 'list_windows' });
    if (!res?.ok) throw new Error(res?.error || '获取 QQ 窗口列表失败');
    return { windows: res.windows || [], gameWindow: res.gameWindow || null };
  }

  async scanCards(hwnd) {
    const res = await this.send({ cmd: 'scan_cards', hwnd: Number(hwnd) });
    if (!res?.ok) throw new Error(res?.error || '扫描 QQ 频道卡片失败');
    return res;
  }

  async clickCard(params) {
    const res = await this.send({ cmd: 'click_card', ...params });
    if (!res?.ok) throw new Error(res?.error || '点击卡片失败');
    return res;
  }

  async scroll(params) {
    const res = await this.send({ cmd: 'scroll', ...params });
    if (!res?.ok) throw new Error(res?.error || '滚动频道列表失败');
    return res;
  }

  async refreshChannel(hwnd, mode = 'background') {
    const res = await this.send({ cmd: 'refresh_channel', hwnd: Number(hwnd), mode }, 30_000);
    if (!res?.ok) throw new Error(res?.error || '刷新 QQ 频道失败');
    return res;
  }

  async dispose() {
    const child = this.proc;
    this.proc = null;
    this.#clearPending();
    if (!child || child.exitCode !== null) return;
    try {
      child.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`, 'utf8');
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 400);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

/**
 * Event-driven auto-clicker for QQ Channel sweet-potato share cards.
 * Clicks cards one by one, awaits real game WebSocket verification, counts unique
 * qualified shops, scrolls automatically, and stops immediately once targetCount is reached.
 */
export class AutoClicker {
  constructor({ store, driver = null, isFeedLoading = () => false, onStatus = () => {} }) {
    this.store = store;
    this.driver = driver || new WindowsUiDriver();
    this.isFeedLoading = isFeedLoading;
    this.onStatus = onStatus;
    this.abortController = null;
    this.runPromise = null;
    this.state = {
      phase: 'idle',
      targetCount: 10,
      minPrice: 370,
      minQuota: 1,
      clickMode: 'auto',
      activeMode: 'background',
      keepGameBehind: true,
      autoRefreshChannel: false,
      autoRefreshIntervalSeconds: 60,
      refreshCount: 0,
      refreshBatchCount: 0,
      hwnd: 0,
      windowTitle: '',
      matchedCount: 0,
      clickedCount: 0,
      soldOutCount: 0,
      lowPriceCount: 0,
      timeoutCount: 0,
      scrollCount: 0,
      lastResult: null,
      message: '未运行',
      warning: '',
    };
  }

  getStatus() {
    return { ...this.state, lastResult: this.state.lastResult ? { ...this.state.lastResult } : null };
  }

  #setState(patch) {
    this.state = { ...this.state, ...patch };
    this.onStatus(this.getStatus());
  }

  normalizeConfig(raw = {}) {
    const targetCount = clampInt(raw.targetCount, 1, 200, 10);
    const minPrice = clampInt(raw.minPrice, 0, 99999, 370);
    const minQuota = clampInt(raw.minQuota, 0, 999999, 1);
    const rawMode = String(raw.clickMode || 'auto').trim().toLowerCase();
    const clickMode = ['background', 'auto', 'foreground'].includes(rawMode) ? rawMode : 'auto';
    const keepGameBehind = raw.keepGameBehind !== undefined ? Boolean(raw.keepGameBehind) : true;
    const autoRefreshChannel = raw.autoRefreshChannel !== undefined ? Boolean(raw.autoRefreshChannel) : false;
    const autoRefreshIntervalSeconds = clampInt(raw.autoRefreshIntervalSeconds, 10, 1800, 60);
    const hwnd = raw.hwnd ? Number(raw.hwnd) : 0;
    const waitTimeoutMs = clampInt(raw.waitTimeoutMs, 1000, 20000, 4500);
    const delayBetweenMs = clampInt(raw.delayBetweenMs, 20, 5000, 450);
    const scrollWaitMs = clampInt(raw.scrollWaitMs, 20, 5000, 950);
    const maxEmptyScrolls = clampInt(raw.maxEmptyScrolls, 1, 20, 6);
    const scrollDelta = clampInt(raw.scrollDelta, -2400, -120, -720);
    const feedLoadTimeoutMs = clampInt(raw.feedLoadTimeoutMs, 200, 30000, 18000);
    const maxClicks = clampInt(raw.maxClicks, targetCount, 1000, Math.max(80, targetCount * 20));
    return {
      targetCount,
      minPrice,
      minQuota,
      clickMode,
      keepGameBehind,
      autoRefreshChannel,
      autoRefreshIntervalSeconds,
      autoRefreshIntervalMs: autoRefreshIntervalSeconds * 1000,
      refreshSettleMs: 3000,
      hwnd,
      waitTimeoutMs,
      delayBetweenMs,
      scrollWaitMs,
      maxEmptyScrolls,
      scrollDelta,
      feedLoadTimeoutMs,
      maxClicks,
    };
  }

  async listWindows() {
    return this.driver.listWindows();
  }

  #sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  #waitForCardOutcome(timeoutMs, signal) {
    let timer = null;
    let sawClick = false;
    let unsub = () => {};
    let settled = false;

    const promise = new Promise((resolve) => {
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        unsub();
        resolve(outcome);
      };

      const onAbort = () => finish({ status: 'aborted' });
      if (signal?.aborted) return finish({ status: 'aborted' });
      signal?.addEventListener('abort', onAbort, { once: true });

      const resetTimer = (ms) => {
        clearTimeout(timer);
        timer = setTimeout(() => finish({ status: 'timeout', sawClick }), ms);
      };
      resetTimer(timeoutMs);

      unsub = this.store.subscribe((event, data) => {
        if (event === 'game_result') {
          finish({ status: 'verified', result: data });
        } else if (event === 'game_click') {
          sawClick = true;
          resetTimer(Math.min(timeoutMs, 2500));
        } else if (event === 'game_visit') {
          resetTimer(Math.min(timeoutMs, 1200));
        }
      });
    });

    return {
      promise,
      wasClickSeen: () => sawClick,
      isSettled: () => settled,
    };
  }

  async #waitForScrollLoad(config, signal, action = null) {
    if (signal?.aborted) {
      return { feedLoaded: false, aborted: true };
    }

    let actionPromise = null;
    const result = await new Promise((resolve) => {
      let timer = null;
      let settled = false;
      let unsub = () => {};
      let sawLoading = !config.requireNewLoad;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        unsub();
        resolve(outcome);
      };

      const onAbort = () => finish({ feedLoaded: false, aborted: true });
      signal?.addEventListener('abort', onAbort, { once: true });

      const armTimeout = (ms) => {
        clearTimeout(timer);
        timer = setTimeout(() => finish({ feedLoaded: false }), ms);
      };

      unsub = this.store.subscribe((event, data) => {
        if (config.requireNewLoad && data?.isFirstPage !== true) return;
        if (event === 'feed_loading') {
          sawLoading = true;
          this.#setState({ message: config.requireNewLoad
            ? '已点击频道顶部“全部”，正在等待最新列表加载...'
            : '代理正在自动连扫下一页，请稍候...' });
          armTimeout(config.feedLoadTimeoutMs);
        } else if (event === 'feed_loaded' && (config.requireNewLoad || !data?.active) && sawLoading) {
          finish({
            feedLoaded: data?.success !== false,
            isFinish: Boolean(data?.isFinish),
            matchedCount: Number(data?.matchedCount || 0),
            keptCount: Number(data?.keptCount || 0),
            fromPrefetch: Boolean(data?.fromPrefetch),
          });
        }
      });

      if (this.isFeedLoading() || config.requireNewLoad) {
        armTimeout(config.feedLoadTimeoutMs);
      } else {
        armTimeout(config.scrollWaitMs);
      }

      if (action) {
        actionPromise = Promise.resolve().then(() => {
          if (!signal?.aborted) return action();
        });
        actionPromise.catch(() => finish({ feedLoaded: false }));
      }
    });
    if (actionPromise) await actionPromise;

    if (result.feedLoaded && !signal?.aborted) {
      const paintSettleMs = Math.min(550, Math.max(25, Math.floor(config.scrollWaitMs * 0.6)));
      await this.#sleep(paintSettleMs, signal);
    }
    return result;
  }

  async #clickAndAwait(hwnd, card, activeMode, gameHwnd, config, signal) {
    const waiter = this.#waitForCardOutcome(config.waitTimeoutMs, signal);

    if (activeMode === 'foreground') {
      await this.driver.clickCard({
        hwnd,
        tag: card.tag || '',
        x: card.x,
        y: card.y,
        mode: 'foreground',
        subMode: 'foreground',
        keepGameBehind: false,
        gameHwnd: 0,
      });
      return waiter.promise;
    }

    if (card.canInvoke && card.tag) {
      await this.driver.clickCard({
        hwnd,
        tag: card.tag,
        x: card.x,
        y: card.y,
        mode: 'background',
        subMode: 'invoke',
        keepGameBehind: config.keepGameBehind,
        gameHwnd,
      });

      const quickRace = await Promise.race([
        waiter.promise.then((res) => ({ done: true, res })),
        this.#sleep(Math.min(1200, Math.floor(config.waitTimeoutMs * 0.4)), signal).then(() => ({ done: false })),
      ]);
      if (quickRace.done) return quickRace.res;
      if (!signal?.aborted && !waiter.wasClickSeen() && !waiter.isSettled()) {
        await this.driver.clickCard({
          hwnd,
          tag: card.tag || '',
          x: card.x,
          y: card.y,
          mode: 'background',
          subMode: 'postmessage',
          keepGameBehind: config.keepGameBehind,
          gameHwnd,
        });
      }
      return waiter.promise;
    }

    await this.driver.clickCard({
      hwnd,
      tag: card.tag || '',
      x: card.x,
      y: card.y,
      mode: 'background',
      subMode: 'postmessage',
      keepGameBehind: config.keepGameBehind,
      gameHwnd,
    });
    return waiter.promise;
  }

  async #resolveTargetWindows(requestedHwnd) {
    const { windows, gameWindow } = await this.driver.listWindows();
    const gameHwnd = gameWindow?.hwnd || 0;
    let selected = null;
    if (requestedHwnd) {
      selected = windows.find((w) => Number(w.hwnd) === Number(requestedHwnd)) || {
        hwnd: Number(requestedHwnd),
        title: `QQ 窗口 (${requestedHwnd})`,
      };
    } else {
      selected = windows[0] || null;
    }
    if (!selected || !selected.hwnd) {
      throw new Error('未检测到可见的 QQ 频道窗口，请保持 QQ 频道（QQ经典牧场）打开且不要最小化');
    }
    return { selected, gameHwnd };
  }

  async testSingleClick(rawConfig = {}) {
    if (this.state.phase === 'running') {
      throw new Error('自动抓取正在运行，请先停止再测试');
    }
    const config = this.normalizeConfig(rawConfig);
    const { selected, gameHwnd } = await this.#resolveTargetWindows(config.hwnd);
    const scan = await this.driver.scanCards(selected.hwnd);
    const cards = Array.isArray(scan.cards) ? scan.cards : [];
    const targetCard = cards.find((c) => c.price === null || c.price >= config.minPrice) || cards[0];
    if (!targetCard) {
      throw new Error('当前频道窗口视野内未扫描到蜜薯卡片，请先开启「QQ 频道高价过滤」并刷新蜜薯售卖列表');
    }
    const mode = config.clickMode === 'foreground' ? 'foreground' : 'background';
    const controller = new AbortController();
    const outcome = await this.#clickAndAwait(selected.hwnd, targetCard, mode, gameHwnd, config, controller.signal);
    return {
      windowTitle: selected.title,
      card: targetCard,
      modeUsed: mode,
      outcome,
    };
  }

  async start(rawConfig = {}) {
    if (this.state.phase === 'running') {
      throw new Error('自动抓取已在运行中');
    }
    const config = this.normalizeConfig(rawConfig);
    const { selected, gameHwnd } = await this.#resolveTargetWindows(config.hwnd);

    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const initialActiveMode = config.clickMode === 'foreground' ? 'foreground' : 'background';

    this.#setState({
      phase: 'running',
      targetCount: config.targetCount,
      minPrice: config.minPrice,
      minQuota: config.minQuota,
      clickMode: config.clickMode,
      activeMode: initialActiveMode,
      keepGameBehind: config.keepGameBehind,
      autoRefreshChannel: config.autoRefreshChannel,
      autoRefreshIntervalSeconds: config.autoRefreshIntervalSeconds,
      refreshCount: 0,
      refreshBatchCount: 0,
      hwnd: selected.hwnd,
      windowTitle: selected.title || '',
      matchedCount: 0,
      clickedCount: 0,
      soldOutCount: 0,
      lowPriceCount: 0,
      timeoutCount: 0,
      scrollCount: 0,
      lastResult: null,
      message: `正在巡检「${selected.title}」...`,
      warning: '',
    });

    this.runPromise = this.#runLoop(selected.hwnd, gameHwnd, config, initialActiveMode, signal).finally(() => {
      if (this.abortController?.signal === signal) {
        this.abortController = null;
      }
      this.runPromise = null;
    });

    return this.getStatus();
  }

  async #runLoop(hwnd, gameHwnd, config, initialMode, signal) {
    const attemptedKeys = new Set();
    const matchedGids = new Set();
    let activeMode = initialMode;
    let consecutiveTimeouts = 0;
    let consecutiveEmptyScrolls = 0;
    let nextRefreshAt = null;
    const refreshBatchKeys = new Set();
    let refreshBatchCount = 0;

    const refreshChannel = async ({ waitForInterval = true, batchCompleted = false } = {}) => {
      if (!config.autoRefreshChannel) return false;
      if (waitForInterval && nextRefreshAt === null) {
        nextRefreshAt = Date.now() + config.autoRefreshIntervalMs;
      }

      const waitMs = waitForInterval ? Math.max(0, nextRefreshAt - Date.now()) : 0;
      if (waitMs > 0) {
        this.#setState({ message: '频道列表已到底，等待刷新间隔后自动刷新并继续抓取...' });
        await this.#sleep(waitMs, signal);
      }
      if (signal.aborted) return true;

      this.#setState({
        message: batchCompleted
          ? `本批 ${AUTO_REFRESH_BATCH_SIZE} 张筛选卡已处理，正在刷新频道...`
          : '正在点击频道列表顶部“全部”刷新...',
      });
      const loadInfo = await this.#waitForScrollLoad(
        { ...config, scrollWaitMs: config.refreshSettleMs, requireNewLoad: true },
        signal,
        () => this.driver.refreshChannel(hwnd, activeMode),
      );
      if (signal.aborted || loadInfo.aborted) return true;
      if (!loadInfo.feedLoaded) {
        throw new Error('已点击频道顶部“全部”，但未确认最新列表加载成功，请检查频道页面与代理连接后重试');
      }

      nextRefreshAt = Date.now() + config.autoRefreshIntervalMs;
      consecutiveEmptyScrolls = 0;
      refreshBatchKeys.clear();
      refreshBatchCount = 0;
      const refreshCount = this.state.refreshCount + 1;
      this.#setState({
        refreshCount,
        refreshBatchCount,
        warning: '',
        message: `频道已完成第 ${refreshCount} 次刷新，重新获取筛选后的前 ${AUTO_REFRESH_BATCH_SIZE} 张卡片...`,
      });
      return true;
    };

    try {
      while (!signal.aborted && matchedGids.size < config.targetCount && this.state.clickedCount < config.maxClicks) {
        if (config.autoRefreshChannel && refreshBatchCount >= AUTO_REFRESH_BATCH_SIZE) {
          const refreshed = await refreshChannel({ waitForInterval: false, batchCompleted: true });
          if (signal.aborted) break;
          if (refreshed) continue;
        }

        const scan = await this.driver.scanCards(hwnd);
        const cards = Array.isArray(scan?.cards) ? scan.cards : [];
        let nextCard = null;
        for (const card of cards) {
          const key = card.key || `xy:${card.x},${card.y}`;
          if (card.price !== null && card.price !== undefined && card.price < config.minPrice) {
            attemptedKeys.add(key);
            continue;
          }
          if (refreshBatchKeys.has(key)) continue;

          if (config.autoRefreshChannel) {
            refreshBatchKeys.add(key);
            refreshBatchCount += 1;
            if (attemptedKeys.has(key)) {
              this.#setState({
                refreshBatchCount,
                message: `本批第 ${refreshBatchCount}/${AUTO_REFRESH_BATCH_SIZE} 张卡已获取过，跳过并继续检查...`,
              });
              if (refreshBatchCount >= AUTO_REFRESH_BATCH_SIZE) break;
              continue;
            }
          } else if (attemptedKeys.has(key)) {
            continue;
          }

          nextCard = { ...card, key };
          break;
        }

        if (nextCard) {
          consecutiveEmptyScrolls = 0;
          attemptedKeys.add(nextCard.key);
          const nextClicked = this.state.clickedCount + 1;
          this.#setState({
            clickedCount: nextClicked,
            refreshBatchCount,
            activeMode,
            message: config.autoRefreshChannel
              ? `正在处理本批第 ${refreshBatchCount}/${AUTO_REFRESH_BATCH_SIZE} 张筛选卡 (${nextCard.price !== null ? `${nextCard.price}币` : '未标价'})...`
              : `正在点击第 ${nextClicked} 张卡 (${nextCard.price !== null ? `${nextCard.price}币` : '未标价'})...`,
          });

          const outcome = await this.#clickAndAwait(hwnd, nextCard, activeMode, gameHwnd, config, signal);
          if (signal.aborted || outcome.status === 'aborted') {
            break;
          }

          if (outcome.status === 'verified' && outcome.result) {
            consecutiveTimeouts = 0;
            const r = outcome.result;
            const quotaOk =
              config.minQuota <= 0 ||
              (r.remainingQuota !== null && r.remainingQuota !== undefined && r.remainingQuota >= config.minQuota);
            const priceOk = r.price !== null && r.price !== undefined && r.price >= config.minPrice;

            if (priceOk && quotaOk && r.gid) {
              matchedGids.add(r.gid);
              this.#setState({
                matchedCount: matchedGids.size,
                lastResult: { gid: r.gid, authorName: r.authorName || '', price: r.price, remainingQuota: r.remainingQuota },
                warning: '',
                message: `命中达标 (${matchedGids.size}/${config.targetCount})：${r.authorName || r.gid} ${r.price}币 余${r.remainingQuota}`,
              });
              if (matchedGids.size >= config.targetCount) {
                this.#setState({
                  phase: 'completed',
                  message: `已抓满 ${matchedGids.size} 条实测达标凭据（≥${config.minPrice}币 且 余≥${config.minQuota}）`,
                });
                return;
              }
            } else {
              const isSoldOut = r.remainingQuota === 0 || (config.minQuota > 0 && (r.remainingQuota ?? 0) < config.minQuota);
              this.#setState({
                soldOutCount: this.state.soldOutCount + (isSoldOut ? 1 : 0),
                lowPriceCount: this.state.lowPriceCount + (!priceOk ? 1 : 0),
                lastResult: { gid: r.gid, authorName: r.authorName || '', price: r.price, remainingQuota: r.remainingQuota },
                message: `跳过：${r.authorName || r.gid} 实测 ${r.price}币 余${r.remainingQuota ?? 0}`,
              });
            }
          } else {
            consecutiveTimeouts += 1;
            const nextTimeouts = this.state.timeoutCount + 1;
            let warnMsg = this.state.warning;
            if (activeMode === 'background' && consecutiveTimeouts >= 2 && this.state.clickedCount <= 3) {
              if (config.clickMode === 'auto') {
                activeMode = 'foreground';
                consecutiveTimeouts = 0;
                warnMsg = '后台点击未触发跳转，已自动切换为「前台兼容点击」模式';
              } else {
                warnMsg = '后台点击连续无响应（QQNT 可能拦截了非焦点点击，或游戏窗口未接入代理）';
              }
            } else if (outcome.wasClickSeen?.() === false && this.state.clickedCount >= 3 && consecutiveTimeouts >= 2) {
              warnMsg = warnMsg || '连续点击未收到游戏 WS 数据，请确认游戏窗口已通过 8910 代理且使用已解锁活动账号';
            }
            this.#setState({
              timeoutCount: nextTimeouts,
              activeMode,
              warning: warnMsg,
              message: `等待超时 (${nextCard.price !== null ? `${nextCard.price}币` : '卡片'})，继续下一张...`,
            });
          }

          await this.#sleep(config.delayBetweenMs, signal);
        } else {
          if (config.autoRefreshChannel && refreshBatchCount >= AUTO_REFRESH_BATCH_SIZE) {
            const refreshed = await refreshChannel({ waitForInterval: false, batchCompleted: true });
            if (signal.aborted) break;
            if (refreshed) continue;
          }

          if (this.isFeedLoading()) {
            const loadInfo = await this.#waitForScrollLoad(config, signal);
            if (signal.aborted || loadInfo.aborted) break;
            if (loadInfo.feedLoaded && (!loadInfo.isFinish || loadInfo.matchedCount > 0 || loadInfo.keptCount > 0)) {
              consecutiveEmptyScrolls = 0;
              if (loadInfo.fromPrefetch) {
                this.#setState({ message: '已秒读后台预加载高价帖，继续巡检...' });
              }
            } else {
              consecutiveEmptyScrolls += 1;
              if (consecutiveEmptyScrolls >= config.maxEmptyScrolls) {
                const refreshed = await refreshChannel();
                if (signal.aborted) break;
                if (refreshed) continue;
                this.#setState({
                  phase: 'completed',
                  message: `当前帖子已到底部，共抓到 ${matchedGids.size}/${config.targetCount} 条实测达标凭据`,
                });
                return;
              }
            }
            continue;
          }

          if (consecutiveEmptyScrolls >= config.maxEmptyScrolls) {
            const refreshed = await refreshChannel();
            if (signal.aborted) break;
            if (refreshed) continue;
            this.#setState({
              phase: 'completed',
              message: `当前帖子已到底部，共抓到 ${matchedGids.size}/${config.targetCount} 条实测达标凭据`,
            });
            return;
          }

          const nextScrolls = this.state.scrollCount + 1;
          this.#setState({
            scrollCount: nextScrolls,
            message: `当前可视卡片已测完，向下滚动触发加载 (第 ${nextScrolls} 次)...`,
          });
          await this.driver.scroll({ hwnd, mode: activeMode, delta: config.scrollDelta });
          const loadInfo = await this.#waitForScrollLoad(config, signal);
          if (signal.aborted || loadInfo.aborted) break;

          if (loadInfo.feedLoaded) {
            if (!loadInfo.isFinish || loadInfo.matchedCount > 0 || loadInfo.keptCount > 0) {
              consecutiveEmptyScrolls = 0;
              if (loadInfo.fromPrefetch) {
                this.#setState({ message: '已秒读后台预加载高价帖，继续巡检...' });
              }
            } else {
              consecutiveEmptyScrolls += 1;
            }
          } else {
            consecutiveEmptyScrolls += 1;
          }
        }
      }

      if (signal.aborted) {
        this.#setState({
          phase: 'stopped',
          message: `已手动停止（已抓 ${matchedGids.size}/${config.targetCount} 条达标凭据）`,
        });
      } else {
        this.#setState({
          phase: 'completed',
          message: `已达到单轮点击上限，共抓到 ${matchedGids.size}/${config.targetCount} 条达标凭据`,
        });
      }
    } catch (error) {
      if (signal.aborted) {
        this.#setState({
          phase: 'stopped',
          message: `已手动停止（已抓 ${matchedGids.size}/${config.targetCount} 条达标凭据）`,
        });
      } else {
        this.#setState({
          phase: 'error',
          warning: error.message || String(error),
          message: `自动抓取异常中止: ${error.message || error}`,
        });
      }
    }
  }

  stop() {
    if (this.abortController) {
      this.abortController.abort();
    }
    if (this.state.phase === 'running') {
      this.#setState({
        phase: 'stopped',
        message: `正在停止（已抓 ${this.state.matchedCount}/${this.state.targetCount} 条）...`,
      });
    }
    return this.getStatus();
  }

  async dispose() {
    this.stop();
    if (this.runPromise) {
      await Promise.race([this.runPromise.catch(() => {}), this.#sleep(500)]);
    }
    await this.driver.dispose().catch(() => {});
  }
}
