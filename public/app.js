const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  settings: null,
  status: null,
  startupWarning: '',
  onebotStatus: null,
  autoClickStatus: null,
  cryptoStatus: null,
  bucket: 'valid',
  page: 1,
  pageSize: 20,
  total: 0,
  totalPages: 1,
  records: [],
  stats: {},
  hosts: [],
  traffic: [],
  previewVisible: false,
  detailRawText: '',
};

function showToast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toastViewport').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatLocalTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19) || '—';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function currentFilters() {
  const quotaFilter = $('#filterQuota')?.value || 'all';
  return {
    bucket: state.bucket,
    minPrice: $('#filterMinPrice').value.trim(),
    minQuota: $('#filterMinQuota')?.value.trim() || '',
    limit: $('#filterLimit').value.trim(),
    keyword: $('#filterKeyword').value.trim(),
    sort: $('#filterSort').value,
    onlyActivityMatch: $('#filterOnlyActivity').checked,
    onlyHasQuota: quotaFilter === 'has_quota',
    quotaFilter,
    dedupMode: 'gid_best_price',
    page: state.page,
    pageSize: state.pageSize,
  };
}

function renderProxyStatus() {
  const st = state.status;
  if (!st) return;
  const badge = $('#proxyBadge');
  badge.dataset.phase = st.phase || 'idle';
  const text = {
    idle: '代理未启动',
    preparing: '正在启动...',
    listening: `监听中 :${st.proxyPort || 8910}`,
    error: '启动异常',
  }[st.phase] || st.phase;
  $('#proxyBadgeText').textContent = text;

  const btn = $('#toggleProxyBtn');
  if (st.phase === 'listening' || st.phase === 'preparing') {
    btn.textContent = '停止并恢复';
    btn.className = 'btn btn-secondary';
  } else {
    btn.textContent = '启动代理监听';
    btn.className = 'btn btn-primary';
  }
  btn.disabled = st.phase === 'preparing';
  $('#diagSessionText').textContent = st.sessionDir ? `日志目录: ${st.sessionDir}` : '日志目录: 未开始';
  const bannerText = st.lastError || state.startupWarning || '';
  const bannerEl = $('#startupBanner');
  if (bannerEl) {
    bannerEl.textContent = bannerText;
    bannerEl.classList.toggle('hidden', !bannerText);
  }
  renderGameWsStatus();
}

function renderGameWsStatus() {
  const badge = $('#gameWsBadge');
  if (!badge) return;
  const connected = Boolean(state.stats?.gameWsConnected);
  const listening = state.status?.phase === 'listening';
  if (connected) {
    badge.dataset.phase = 'connected';
    $('#gameWsText').textContent = '游戏已接入解密';
  } else if (listening) {
    badge.dataset.phase = 'preparing';
    $('#gameWsText').textContent = '请重开游戏窗口';
  } else {
    badge.dataset.phase = 'idle';
    $('#gameWsText').textContent = '游戏未接入';
  }
}

function renderOneBotStatus() {
  const ob = state.onebotStatus;
  if (!ob) return;
  const dot = $('#onebotDot');
  dot.classList.toggle('on', Boolean(ob.connected));

  const badge = $('#onebotStatusBadge');
  badge.dataset.phase = ob.connected ? 'connected' : ob.connecting ? 'connecting' : ob.lastError ? 'error' : 'idle';
  $('#onebotStatusText').textContent = ob.connected
    ? '已连接'
    : ob.connecting
      ? '连接中...'
      : ob.lastError || '未连接';
  $('#onebotCounterText').textContent = `已收消息 ${ob.messageCount || 0} · 提取卡片 ${ob.cardCount || 0}`;
}

function renderCryptoStatus() {
  const cs = state.cryptoStatus;
  if (!cs) return;
  const badge = $('#tsdkStatusBadge');
  badge.dataset.phase = cs.ready ? 'connected' : cs.available ? 'connecting' : 'error';
  $('#tsdkStatusText').textContent = cs.ready
    ? 'TSDK 解密就绪'
    : cs.error || (cs.available ? 'TSDK 待初始化' : '未找到 tsdk.wasm');
  badge.title = cs.wasmPath || cs.error || '';
}

function renderChannelFilterBar(stats = state.stats) {
  const cf = stats?.channelFilterStats;
  if (cf && cf.pagesFiltered > 0) {
    const skippedText = cf.soldOutSkipped > 0 ? ` · 隐藏已满 ${cf.soldOutSkipped} 帖` : '';
    $('#channelFilterStatText').textContent = `已过滤 ${cf.pagesFiltered} 页 · 保留 ${cf.matchedFeedsKept}/${cf.totalFeedsSeen} 达标帖${skippedText}`;
  } else if (state.settings?.channelFeedFilterEnabled) {
    $('#channelFilterStatText').textContent = `已启用 ≥ ${state.settings.channelFeedMinPrice || 400} 币 · 刷新 QQ 频道生效`;
  } else {
    $('#channelFilterStatText').textContent = '未开启过滤 · 勾选后刷新 QQ 频道即可只看高价帖';
  }
}

function renderStats(stats = state.stats) {
  $('#validCountPill').textContent = stats.validCount ?? 0;
  $('#shortLinkCountPill').textContent = stats.shortLinkCount ?? 0;
  const maxP = state.bucket === 'valid'
    ? (stats.maxValidPrice ?? stats.maxPrice)
    : stats.maxPrice;
  $('#maxPriceText').textContent = maxP !== null && maxP !== undefined ? `${maxP} 币` : '—';
  $('#trafficCountText').textContent = stats.trafficCount ?? 0;
  const soldOutCount = stats.soldOutCount ?? 0;
  const soldOutEl = $('#soldOutCountText');
  if (soldOutEl) soldOutEl.textContent = soldOutCount;
  const clearSoldOutBtn = $('#clearSoldOutBtn');
  if (clearSoldOutBtn) clearSoldOutBtn.disabled = soldOutCount <= 0;
  renderChannelFilterBar(stats);
  renderGameWsStatus();
}

function renderAutoClickStatus(prevPhase = null, prevRefreshCount = null) {
  const st = state.autoClickStatus;
  if (!st) return;
  const badge = $('#autoScanBadge');
  const badgeText = $('#autoScanBadgeText');
  const toggleBtn = $('#toggleAutoScanBtn');
  const statusRow = $('#autoScanStatusRow');
  const phase = st.phase || 'idle';

  if (badge) {
    badge.dataset.phase = phase === 'running' ? 'listening' : phase === 'completed' ? 'connected' : phase === 'error' ? 'error' : 'idle';
  }
  if (badgeText) {
    badgeText.textContent = {
      idle: '待机',
      running: `巡检中 ${st.matchedCount || 0}/${st.targetCount || 10}`,
      completed: `已完成 ${st.matchedCount || 0}/${st.targetCount || 10}`,
      stopped: `已停止 ${st.matchedCount || 0}/${st.targetCount || 10}`,
      error: '异常中止',
    }[phase] || phase;
  }
  if (toggleBtn) {
    if (phase === 'running') {
      toggleBtn.textContent = '停止抓取';
      toggleBtn.className = 'btn btn-secondary btn-xs';
    } else {
      toggleBtn.textContent = '开始自动抓取';
      toggleBtn.className = 'btn btn-primary btn-xs';
    }
  }
  if (statusRow) {
    const show = phase !== 'idle';
    statusRow.classList.toggle('hidden', !show);
    if (show) {
      $('#autoScanProgressText').textContent =
        `达标 ${st.matchedCount || 0}/${st.targetCount || 10} · 已点 ${st.clickedCount || 0} (满 ${st.soldOutCount || 0} / 低价 ${st.lowPriceCount || 0} / 翻页 ${st.scrollCount || 0} / 刷新 ${st.refreshCount || 0})`;
      $('#autoScanMessageText').textContent = st.message || '';
      const warnEl = $('#autoScanWarnText');
      if (st.warning) {
        warnEl.textContent = `⚠ ${st.warning}`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.textContent = '';
        warnEl.classList.add('hidden');
      }
    }
  }
  if (prevRefreshCount !== null) {
    const firstNewRefresh = Number(prevRefreshCount) + 1;
    const currentRefreshCount = Number(st.refreshCount) || 0;
    for (let count = firstNewRefresh; count <= currentRefreshCount; count += 1) {
      showToast(`频道刷新成功（第 ${count} 次）`, 'success');
    }
  }
  if (prevPhase === 'running' && phase === 'completed') {
    showToast(st.message || '自动抓取完成', 'success');
  }
}

function readAutoClickConfig() {
  return {
    targetCount: Number($('#autoTargetCount')?.value) || 10,
    minPrice: Number($('#autoMinPrice')?.value) || 0,
    minQuota: Number($('#autoMinQuota')?.value ?? 1),
    clickMode: $('#autoClickMode')?.value || 'auto',
    keepGameBehind: Boolean($('#autoKeepGameBehind')?.checked ?? true),
    autoRefreshChannel: Boolean($('#autoRefreshChannel')?.checked ?? false),
    autoRefreshIntervalSeconds: Number($('#autoRefreshIntervalSeconds')?.value) || 60,
    hwnd: Number($('#autoWindowSelect')?.value) || 0,
  };
}

function saveAutoClickConfig() {
  try {
    const cfg = readAutoClickConfig();
    localStorage.setItem('qq_channel_auto_click_cfg', JSON.stringify({
      targetCount: cfg.targetCount,
      minPrice: cfg.minPrice,
      minQuota: cfg.minQuota,
      clickMode: cfg.clickMode,
      keepGameBehind: cfg.keepGameBehind,
      autoRefreshChannel: cfg.autoRefreshChannel,
      autoRefreshIntervalSeconds: cfg.autoRefreshIntervalSeconds,
    }));
  } catch {
    // ignore storage errors
  }
}

function loadAutoClickConfig() {
  let saved = null;
  try {
    const raw = localStorage.getItem('qq_channel_auto_click_cfg');
    if (raw) saved = JSON.parse(raw);
  } catch {
    saved = null;
  }
  if ($('#autoTargetCount')) $('#autoTargetCount').value = saved?.targetCount ?? 10;
  if ($('#autoMinPrice')) $('#autoMinPrice').value = saved?.minPrice ?? state.settings?.channelFeedMinPrice ?? 370;
  if ($('#autoMinQuota')) $('#autoMinQuota').value = saved?.minQuota ?? 1;
  if ($('#autoClickMode') && saved?.clickMode) $('#autoClickMode').value = saved.clickMode;
  if ($('#autoKeepGameBehind') && saved?.keepGameBehind !== undefined) {
    $('#autoKeepGameBehind').checked = Boolean(saved.keepGameBehind);
  }
  if ($('#autoRefreshChannel')) $('#autoRefreshChannel').checked = Boolean(saved?.autoRefreshChannel ?? false);
  if ($('#autoRefreshIntervalSeconds')) $('#autoRefreshIntervalSeconds').value = saved?.autoRefreshIntervalSeconds ?? 60;
}

function renderBucketChrome() {
  $$('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.bucket === state.bucket));
  const isShort = state.bucket === 'short_link';
  $('#shortLinkNotice').classList.toggle('hidden', !isShort);
  $('#credColumnTitle').textContent = isShort ? '频道短链 (不含 gid)' : '有效凭据 (gid:ark_token)';
  $('#copyExportBtn').textContent = isShort ? '复制短链' : '复制凭据';
  $('#downloadTxtBtn').textContent = isShort ? '导出短链备查 .txt' : '导出 .txt';
}

function renderRecords() {
  const body = $('#recordsBody');
  const empty = $('#emptyState');

  if (!state.records.length) {
    body.innerHTML = '';
    empty.classList.remove('hidden');
    const resetBtn = $('#resetFiltersBtn');
    const hasHiddenValid = state.bucket === 'valid' && (state.stats?.validCount || 0) > 0;
    if (hasHiddenValid) {
      $('#emptyTitle').textContent = '当前筛选条件已隐藏全部记录';
      $('#emptyDesc').textContent = `库存仍有 ${state.stats.validCount} 条有效凭据，可放宽最低价、余量筛选或搜索关键词后查看。`;
      $('#emptyActions').classList.remove('hidden');
      if (resetBtn) resetBtn.classList.remove('hidden');
    } else if (state.bucket === 'valid') {
      $('#emptyTitle').textContent = '暂无可导出的 gid:ark_token 凭据';
      $('#emptyDesc').innerHTML =
        '开着 <strong>代理监听</strong> + 游戏窗口（小号亦可），配合上方 <strong>QQ 频道高价过滤</strong> 直接点频道内高价卡，或通过 <strong>QQ 群监听</strong> / <strong>手动导入</strong> 获取完整 <code>gid:ark_token</code>。';
      $('#emptyActions').classList.remove('hidden');
      if (resetBtn) resetBtn.classList.add('hidden');
    } else {
      $('#emptyTitle').textContent = '暂无频道短链记录';
      $('#emptyDesc').textContent = '开启代理监听并在 QQ 频道滚动浏览，或调整上方最低收购价筛选条件。';
      $('#emptyActions').classList.add('hidden');
      if (resetBtn) resetBtn.classList.add('hidden');
    }
  } else {
    empty.classList.add('hidden');
    body.innerHTML = state.records
      .map((r) => {
        const hasPrice = r.price !== null && r.price !== undefined;
        const verifiedChip =
          r.priceSource === 'game_verified'
            ? '<span class="verified-chip">实测</span>'
            : r.priceSource === 'channel_matched'
              ? '<span class="channel-price-chip">频道价</span>'
              : '';
        const priceBadge = hasPrice
          ? `<div class="price-top"><span class="price-badge ${r.price >= 400 ? 'high' : ''}">${r.price} 币</span>${verifiedChip}</div>`
          : '<span class="price-badge unknown">未识别</span>';
        const hasQuota = r.remainingQuota !== null && r.remainingQuota !== undefined;
        const quotaBadge = hasQuota
          ? `<span class="quota-pill ${r.remainingQuota > 0 ? 'ok' : 'empty'}">${r.remainingQuota > 0 ? `余 ${r.remainingQuota}` : '已满 (0)'}</span>`
          : '';

        const hasGidToken = Boolean(r.gid && r.ark_token);
        const kindTag = hasGidToken
          ? '<span class="tag tag-green">gid:token</span>'
          : r.ark_biz_param
            ? '<span class="tag tag-green">biz_param</span>'
            : r.credentialValid
              ? '<span class="tag tag-green">有效卡片</span>'
              : '<span class="tag tag-blue">频道短链</span>';
        const credText = hasGidToken
          ? `${r.gid}:${r.ark_token}`
          : r.ark_biz_param || r.shareUrl || '—';

        const sourceText = r.groupId
          ? `群 ${r.groupId}`
          : r.channelName
            ? `频道·${r.channelName}`
            : r.sourceHost || r.sourceType || '—';
        const latestTs = r.lastSeenAt || r.capturedAt;
        const timeText = formatLocalTime(latestTs);
        const timeTitle =
          r.lastSeenAt && r.capturedAt && r.lastSeenAt !== r.capturedAt
            ? `首次捕获: ${formatLocalTime(r.capturedAt)} / 最近更新: ${formatLocalTime(r.lastSeenAt)}`
            : '';
        const author = r.authorName
          ? `铺主：${r.authorName}${r.hostLevel ? ` (Lv.${r.hostLevel})` : ''}`
          : '';
        const subLine = [author, r.postText].filter(Boolean).join(' · ').slice(0, 75);
        const soldOutBtn =
          r.remainingQuota !== 0
            ? `<button class="btn btn-ghost btn-xs" data-soldout-id="${escapeHtml(r.id)}" type="button" title="标记为已满 (0)，并同步在 QQ 频道隐藏">标满</button>`
            : '';

        return `
          <tr>
            <td><div class="price-cell">${priceBadge}${quotaBadge}</div></td>
            <td>
              <div class="cred-wrap">
                ${kindTag}
                <div class="mono cred-line" title="${escapeHtml(credText)}">${escapeHtml(credText)}</div>
              </div>
            </td>
            <td>
              <div class="desc-main">${escapeHtml(r.desc || r.title || '（无描述）')}</div>
              ${subLine ? `<div class="desc-sub">${escapeHtml(subLine)}</div>` : ''}
            </td>
            <td class="muted-sm">${escapeHtml(sourceText)}</td>
            <td class="mono muted-sm" title="${escapeHtml(timeTitle)}">${escapeHtml(timeText)}</td>
            <td>
              <div class="row-actions">
                <button class="btn btn-secondary btn-xs" data-copy-id="${escapeHtml(r.id)}" type="button">复制</button>
                ${soldOutBtn}
                <button class="btn btn-ghost btn-xs" data-detail-id="${escapeHtml(r.id)}" type="button">详情</button>
                <button class="btn btn-danger-ghost btn-xs" data-delete-id="${escapeHtml(r.id)}" type="button">删</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  $('#pageInfo').textContent = `共 ${state.total} 条 · 第 ${state.page} / ${state.totalPages} 页`;
  $('#prevPageBtn').disabled = state.page <= 1;
  $('#nextPageBtn').disabled = state.page >= state.totalPages;
}

function renderSettingsForm() {
  const s = state.settings;
  if (!s) return;
  $('#settingProxyPort').value = s.proxyPort;
  $('#settingCustomRegex').value = s.customPriceRegex || '';
  $('#settingKeywords').value = s.activityKeywords || '';
  $('#settingTsdkPath').value = s.tsdkWasmPath || '';
  $('#settingTargetHosts').value = (s.targetHosts || []).join('\n');
  $('#settingInterceptAllQq').checked = Boolean(s.interceptAllQq);
  $('#settingSaveRawLogs').checked = Boolean(s.saveRawLogs);
  $('#settingPersistentCa').checked = Boolean(s.persistentCa);
  $('#onebotWsUrl').value = s.onebotWsUrl || '';
  $('#onebotToken').value = s.onebotToken || '';
  $('#onebotGroupIds').value = s.onebotGroupIds || '';
  $('#channelFeedFilterEnabled').checked = Boolean(s.channelFeedFilterEnabled);
  $('#channelFeedMinPrice').value = s.channelFeedMinPrice ?? 400;
  if ($('#channelFeedHideSoldOut')) {
    $('#channelFeedHideSoldOut').checked = s.channelFeedHideSoldOut !== false;
  }
  renderChannelFilterBar(state.stats);
}

function renderHosts() {
  const body = $('#hostsBody');
  if (!state.hosts.length) {
    body.innerHTML = '<tr><td class="empty-mini">暂无连接记录</td></tr>';
    return;
  }
  body.innerHTML = state.hosts
    .map((h) => `
      <tr>
        <td class="mono">${escapeHtml(h.host)}:${h.port} (${h.count})</td>
        <td style="text-align:right;">
          ${h.intercepted
            ? `<button class="btn btn-ghost btn-xs" data-remove-host="${escapeHtml(h.host)}" type="button">已拦截·移除</button>`
            : `<button class="btn btn-secondary btn-xs" data-add-host="${escapeHtml(h.host)}" type="button">+ 加入拦截</button>`}
        </td>
      </tr>
    `)
    .join('');
}

function renderTraffic() {
  const body = $('#trafficBody');
  if (!state.traffic.length) {
    body.innerHTML = '<tr><td class="empty-mini">暂无已解密响应</td></tr>';
    return;
  }
  body.innerHTML = state.traffic
    .slice(0, 60)
    .map((t) => `
      <tr class="clickable" data-traffic-id="${escapeHtml(t.id)}">
        <td class="mono">${escapeHtml(t.host + (t.path || '').slice(0, 42))}</td>
        <td style="text-align:right;" class="muted-sm">${t.bytes}B · 命中 ${t.parsedCount}</td>
      </tr>
    `)
    .join('');
}

async function refreshRecords() {
  const f = currentFilters();
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) {
    if (v !== '' && v !== null && v !== undefined) {
      params.set(k, String(v));
    }
  }
  const data = await api(`/api/records?${params.toString()}`);
  state.records = data.items || [];
  state.total = data.total ?? state.records.length;
  state.page = data.page ?? 1;
  state.totalPages = data.totalPages ?? 1;
  state.stats = data.stats || {};
  renderStats(state.stats);
  renderRecords();
  if (state.previewVisible) {
    await refreshExportPreview();
  }
}

async function buildExportPayload(saveToDisk = false) {
  const isShort = state.bucket === 'short_link';
  const f = currentFilters();
  return api('/api/export', {
    method: 'POST',
    body: JSON.stringify({
      filters: f,
      format: isShort ? 'share_url' : 'credential',
      includeComments: $('#exportWithComments').checked,
      allowShortLinks: isShort,
      saveToDisk,
    }),
  });
}

async function refreshExportPreview() {
  const res = await buildExportPayload(false);
  $('#exportPreviewMeta').textContent = `共可导出 ${res.count} 条（已匹配 ${res.totalMatched} 条）`;
  $('#exportPreviewText').value = res.text || '# 当前条件下暂无可导出记录';
}

function openModal(id) {
  $(`#${id}`).classList.remove('hidden');
}

function closeModal(id) {
  $(`#${id}`).classList.add('hidden');
}

function openDetailModal(title, text, enableSearch = false) {
  state.detailRawText = text;
  $('#detailModalTitle').textContent = title;
  $('#detailModalPre').textContent = text;
  $('#detailSearchInput').value = '';
  $('#detailSearchCount').textContent = '';
  $('#detailSearchRow').classList.toggle('hidden', !enableSearch);
  openModal('detailModal');
}

async function bootstrap() {
  const data = await api('/api/bootstrap');
  state.settings = data.settings;
  state.status = data.status;
  state.onebotStatus = data.onebotStatus;
  state.autoClickStatus = data.autoClickStatus || null;
  state.cryptoStatus = data.cryptoStatus;
  state.hosts = data.hosts || [];
  state.traffic = data.traffic || [];
  state.startupWarning = data.startupWarning || '';
  $('#onebotWebhookUrl').textContent = `${location.origin}/api/onebot/event`;
  loadAutoClickConfig();
  renderSettingsForm();
  renderProxyStatus();
  renderOneBotStatus();
  renderCryptoStatus();
  renderGameWsStatus();
  renderAutoClickStatus();
  renderBucketChrome();
  renderHosts();
  renderTraffic();
  const savedQuotaFilter = localStorage.getItem('qq_channel_quota_filter');
  if (savedQuotaFilter && $('#filterQuota')) {
    $('#filterQuota').value = savedQuotaFilter;
  }
  await refreshRecords();
}

function connectSse() {
  const es = new EventSource('/api/events');
  let timer = null;
  const scheduleRefresh = () => {
    clearTimeout(timer);
    timer = setTimeout(() => refreshRecords().catch(() => {}), 200);
  };

  es.addEventListener('status', (ev) => {
    state.status = JSON.parse(ev.data);
    renderProxyStatus();
  });
  es.addEventListener('onebot', (ev) => {
    state.onebotStatus = JSON.parse(ev.data);
    renderOneBotStatus();
  });
  es.addEventListener('auto_click', (ev) => {
    const prevPhase = state.autoClickStatus?.phase || null;
    const prevRefreshCount = state.autoClickStatus?.refreshCount ?? null;
    state.autoClickStatus = JSON.parse(ev.data);
    renderAutoClickStatus(prevPhase, prevRefreshCount);
  });
  es.addEventListener('settings', (ev) => {
    state.settings = JSON.parse(ev.data);
    renderSettingsForm();
  });
  es.addEventListener('record', (ev) => {
    const p = JSON.parse(ev.data);
    if (p.stats) renderStats(p.stats);
    scheduleRefresh();
  });
  es.addEventListener('channel_filter', (ev) => {
    const cf = JSON.parse(ev.data);
    state.stats = { ...state.stats, channelFilterStats: cf };
    renderChannelFilterBar(state.stats);
  });
  es.addEventListener('game_ws', (ev) => {
    const gw = JSON.parse(ev.data);
    state.stats = { ...state.stats, gameWsConnected: Boolean(gw.connected), gameWsLastFrameAt: gw.lastFrameAt || null };
    renderGameWsStatus();
  });
  es.addEventListener('cleared', () => scheduleRefresh());
  es.addEventListener('host', (ev) => {
    const hostObj = JSON.parse(ev.data);
    const idx = state.hosts.findIndex((h) => h.host === hostObj.host);
    if (idx >= 0) state.hosts[idx] = hostObj;
    else state.hosts.unshift(hostObj);
    state.hosts.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    renderHosts();
  });
  es.addEventListener('traffic', (ev) => {
    const item = JSON.parse(ev.data);
    state.traffic.unshift(item);
    if (state.traffic.length > 200) state.traffic.length = 200;
    $('#trafficCountText').textContent = Number($('#trafficCountText').textContent || 0) + 1;
    renderTraffic();
  });
}

function bindEvents() {
  // Topbar actions
  $('#toggleProxyBtn').addEventListener('click', async () => {
    const active = state.status?.phase === 'listening' || state.status?.phase === 'preparing';
    try {
      $('#toggleProxyBtn').disabled = true;
      if (active) {
        await api('/api/capture/stop', { method: 'POST' });
        showToast('代理已停止并恢复网络', 'success');
      } else {
        await api('/api/capture/start', { method: 'POST' });
        showToast('代理监听已启动', 'success');
      }
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      renderProxyStatus();
    }
  });

  $('#cleanupBtn').addEventListener('click', async () => {
    try {
      await api('/api/network/cleanup', { method: 'POST', body: JSON.stringify({ removePersistent: true }) });
      showToast('系统代理与本地证书已清理', 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#openOnebotBtn').addEventListener('click', () => openModal('onebotModal'));
  $('#emptyOpenOnebotBtn').addEventListener('click', () => openModal('onebotModal'));
  $('#openImportBtn').addEventListener('click', () => openModal('importModal'));
  $('#emptyOpenImportBtn').addEventListener('click', () => openModal('importModal'));
  $('#openDiagBtn').addEventListener('click', () => openModal('diagModal'));
  $('#emptyViewShortBtn').addEventListener('click', () => {
    state.bucket = 'short_link';
    state.page = 1;
    renderBucketChrome();
    refreshRecords().catch(() => {});
  });

  // Modal close handlers
  document.addEventListener('click', (e) => {
    const target = e.target.closest('[data-close-modal]');
    if (target) closeModal(target.dataset.closeModal);
  });

  // Segmented bucket switch
  $$('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.bucket = btn.dataset.bucket;
      state.page = 1;
      renderBucketChrome();
      refreshRecords().catch(() => {});
    });
  });

  // Price pills & filters
  $('#pricePills').addEventListener('click', (e) => {
    const pill = e.target.closest('.pill');
    if (!pill) return;
    $$('#pricePills .pill').forEach((p) => p.classList.toggle('active', p === pill));
    $('#filterMinPrice').value = pill.dataset.min || '';
    state.page = 1;
    refreshRecords().catch(() => {});
  });

  ['#filterMinPrice', '#filterMinQuota', '#filterLimit', '#filterKeyword', '#filterSort', '#filterOnlyActivity', '#filterQuota'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('input', () => {
      state.page = 1;
      refreshRecords().catch(() => {});
    });
    el.addEventListener('change', () => {
      if (sel === '#filterQuota') {
        localStorage.setItem('qq_channel_quota_filter', el.value);
      }
      state.page = 1;
      refreshRecords().catch(() => {});
    });
  });

  if ($('#resetFiltersBtn')) {
    $('#resetFiltersBtn').addEventListener('click', () => {
      $('#filterMinPrice').value = '';
      if ($('#filterMinQuota')) $('#filterMinQuota').value = '';
      if ($('#filterQuota')) {
        $('#filterQuota').value = 'all';
        localStorage.setItem('qq_channel_quota_filter', 'all');
      }
      $('#filterKeyword').value = '';
      $$('#pricePills .pill').forEach((p) => p.classList.toggle('active', p.dataset.min === ''));
      state.page = 1;
      refreshRecords().catch(() => {});
    });
  }

  async function saveChannelFilterSettings() {
    const enabled = $('#channelFeedFilterEnabled').checked;
    const minPrice = Number($('#channelFeedMinPrice').value) || 0;
    const hideSoldOut = $('#channelFeedHideSoldOut') ? $('#channelFeedHideSoldOut').checked : true;
    const res = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        channelFeedFilterEnabled: enabled,
        channelFeedMinPrice: minPrice,
        channelFeedHideSoldOut: hideSoldOut,
      }),
    });
    state.settings = res.settings;
    if (res.cryptoStatus) {
      state.cryptoStatus = res.cryptoStatus;
      renderCryptoStatus();
    }
    renderSettingsForm();
    showToast(
      enabled
        ? `已开启频道过滤：QQ 频道将只显示 ≥ ${minPrice} 币帖子${hideSoldOut ? '（已隐藏已满铺主）' : ''}`
        : '已关闭 QQ 频道高价过滤',
      'success',
    );
  }

  $('#channelFeedFilterEnabled').addEventListener('change', () => {
    saveChannelFilterSettings().catch((e) => showToast(e.message, 'error'));
  });
  if ($('#channelFeedHideSoldOut')) {
    $('#channelFeedHideSoldOut').addEventListener('change', () => {
      saveChannelFilterSettings().catch((e) => showToast(e.message, 'error'));
    });
  }
  $('#applyChannelFilterBtn').addEventListener('click', () => {
    saveChannelFilterSettings().catch((e) => showToast(e.message, 'error'));
  });

  // Auto-click controls
  ['#autoTargetCount', '#autoMinPrice', '#autoMinQuota', '#autoClickMode', '#autoKeepGameBehind', '#autoRefreshChannel', '#autoRefreshIntervalSeconds'].forEach((sel) => {
    $(sel)?.addEventListener('change', saveAutoClickConfig);
    $(sel)?.addEventListener('input', saveAutoClickConfig);
  });

  $('#detectWindowsBtn')?.addEventListener('click', async () => {
    try {
      $('#detectWindowsBtn').disabled = true;
      const res = await api('/api/auto-click/windows');
      const sel = $('#autoWindowSelect');
      const prev = sel.value;
      sel.innerHTML = '<option value="">自动检测 QQ 频道窗口</option>' +
        (res.windows || []).map((w) =>
          `<option value="${w.hwnd}">${escapeHtml(w.title)} (${w.width}x${w.height})</option>`,
        ).join('');
      if (prev && (res.windows || []).some((w) => String(w.hwnd) === prev)) {
        sel.value = prev;
      } else if (res.windows?.length) {
        sel.value = String(res.windows[0].hwnd);
      }
      const gameHint = res.gameWindow ? `；已找到游戏窗口` : `；未检测到农场小窗`;
      showToast(`已发现 ${(res.windows || []).length} 个 QQ 窗口${gameHint}`, res.windows?.length ? 'success' : 'error');
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      $('#detectWindowsBtn').disabled = false;
    }
  });

  $('#testAutoClickBtn')?.addEventListener('click', async () => {
    try {
      $('#testAutoClickBtn').disabled = true;
      saveAutoClickConfig();
      const res = await api('/api/auto-click/test', {
        method: 'POST',
        body: JSON.stringify(readAutoClickConfig()),
      });
      if (res.outcome?.status === 'verified' && res.outcome?.result) {
        const r = res.outcome.result;
        showToast(`测试成功：${r.authorName || r.gid} 实测 ${r.price}币 · 余${r.remainingQuota}`, 'success');
      } else {
        showToast(`测试完成 (${res.modeUsed})：未收到游戏回包 (${res.outcome?.status || 'timeout'})，可换「前台兼容点击」或检查游戏接入状态`, 'error');
      }
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      $('#testAutoClickBtn').disabled = false;
    }
  });

  $('#toggleAutoScanBtn')?.addEventListener('click', async () => {
    const running = state.autoClickStatus?.phase === 'running';
    try {
      $('#toggleAutoScanBtn').disabled = true;
      if (running) {
        const res = await api('/api/auto-click/stop', { method: 'POST' });
        state.autoClickStatus = res.status;
        renderAutoClickStatus();
        showToast('已发送停止指令', 'info');
      } else {
        saveAutoClickConfig();
        const res = await api('/api/auto-click/start', {
          method: 'POST',
          body: JSON.stringify(readAutoClickConfig()),
        });
        state.autoClickStatus = res.status;
        renderAutoClickStatus();
        showToast('已开始自动巡检抓凭据', 'success');
      }
    } catch (e) {
      showToast(e.message, 'error');
    } finally {
      $('#toggleAutoScanBtn').disabled = false;
    }
  });

  // Pagination
  $('#pageSizeSelect').addEventListener('change', (e) => {
    state.pageSize = Number(e.target.value) || 20;
    state.page = 1;
    refreshRecords().catch(() => {});
  });
  $('#prevPageBtn').addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      refreshRecords().catch(() => {});
    }
  });
  $('#nextPageBtn').addEventListener('click', () => {
    if (state.page < state.totalPages) {
      state.page += 1;
      refreshRecords().catch(() => {});
    }
  });

  // Export & preview
  $('#exportWithComments').addEventListener('change', () => {
    if (state.previewVisible) refreshExportPreview().catch(() => {});
  });
  $('#previewExportBtn').addEventListener('click', async () => {
    state.previewVisible = !state.previewVisible;
    $('#exportPreviewWrap').classList.toggle('hidden', !state.previewVisible);
    if (state.previewVisible) await refreshExportPreview();
  });
  $('#closePreviewBtn').addEventListener('click', () => {
    state.previewVisible = false;
    $('#exportPreviewWrap').classList.add('hidden');
  });

  $('#copyExportBtn').addEventListener('click', async () => {
    try {
      const res = await buildExportPayload(false);
      if (!res.count) return showToast('当前没有可复制的记录', 'error');
      await navigator.clipboard.writeText(res.text);
      showToast(`已复制 ${res.count} 条到剪贴板`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#downloadTxtBtn').addEventListener('click', async () => {
    try {
      const res = await buildExportPayload(true);
      if (!res.count) return showToast('当前没有可导出的记录', 'error');
      const minP = $('#filterMinPrice').value.trim();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const prefix = state.bucket === 'short_link' ? 'qq-channel-shortlinks' : 'qq-farm-shares';
      const filename = `${prefix}${minP ? `-gte${minP}` : ''}-${stamp}.txt`;
      const blob = new Blob([res.text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      showToast(`已导出 ${res.count} 条到 TXT`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#reparseBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/reparse', { method: 'POST' });
      if (res.cryptoStatus) {
        state.cryptoStatus = res.cryptoStatus;
        renderCryptoStatus();
      }
      await refreshRecords();
      showToast(`已重跑历史日志 ${res.reparsedLogs} 条（新增 ${res.addedFromLogs} / 更新 ${res.updatedRecords}）`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#clearSoldOutBtn')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/records/clear-sold-out', { method: 'POST' });
      state.page = 1;
      await refreshRecords();
      showToast(`已移除 ${res.removedCount || 0} 个已满 (0) 铺子（频道内仍会自动隐藏）`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#clearBtn').addEventListener('click', async () => {
    if (!confirm('确定要清空所有已捕获记录吗？')) return;
    await api('/api/records/clear', { method: 'POST' });
    state.page = 1;
    await refreshRecords();
    showToast('已清空记录', 'success');
  });

  // Table row actions
  $('#recordsBody').addEventListener('click', async (e) => {
    const copyId = e.target.dataset.copyId;
    const soldoutId = e.target.dataset.soldoutId;
    const detailId = e.target.dataset.detailId;
    const deleteId = e.target.dataset.deleteId;
    if (copyId) {
      const r = state.records.find((x) => x.id === copyId);
      if (!r) return;
      const val = r.gid && r.ark_token ? `${r.gid}:${r.ark_token}` : r.ark_biz_param || r.shareUrl || r.rawCardJson;
      if (!val) return;
      await navigator.clipboard.writeText(val);
      showToast('已复制到剪贴板', 'success');
    } else if (soldoutId) {
      try {
        await api(`/api/records/${encodeURIComponent(soldoutId)}/mark-sold-out`, { method: 'POST' });
        await refreshRecords();
        showToast('已标记为已满 (0)', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    } else if (detailId) {
      const r = state.records.find((x) => x.id === detailId);
      if (r) openDetailModal(`记录详情 (${r.gid || r.shortCode || r.id})`, JSON.stringify(r, null, 2), false);
    } else if (deleteId) {
      await api(`/api/records/${encodeURIComponent(deleteId)}`, { method: 'DELETE' });
      await refreshRecords();
    }
  });

  // OneBot modal actions
  $('#onebotConnectBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/onebot/connect', {
        method: 'POST',
        body: JSON.stringify({
          wsUrl: $('#onebotWsUrl').value.trim(),
          token: $('#onebotToken').value.trim(),
          groupIds: $('#onebotGroupIds').value.trim(),
        }),
      });
      state.onebotStatus = res.status;
      state.settings = res.settings;
      renderOneBotStatus();
      showToast('已发起 OneBot 连接', 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#onebotDisconnectBtn').addEventListener('click', async () => {
    const res = await api('/api/onebot/disconnect', { method: 'POST' });
    state.onebotStatus = res.status;
    renderOneBotStatus();
    showToast('已断开 QQ 群监听', 'info');
  });

  $('#copyWebhookBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('#onebotWebhookUrl').textContent);
    showToast('已复制 HTTP 上报地址', 'success');
  });

  // Import modal actions
  $('#importFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    $('#importTextArea').value = await file.text();
  });

  $('#importSubmitBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/import', {
        method: 'POST',
        body: JSON.stringify({ content: $('#importTextArea').value }),
      });
      const box = $('#importResult');
      box.textContent = `解析完成（${res.parsedFormat}）：共识别 ${res.totalParsed} 条，新增 ${res.addedCount} 条，更新 ${res.updatedCount} 条。`;
      box.classList.remove('hidden');
      state.page = 1;
      await refreshRecords();
      showToast(`导入成功：新增 ${res.addedCount} 条`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#importCaptureDirBtn').addEventListener('click', async () => {
    try {
      const dirPath = $('#importCaptureDirInput').value.trim();
      const res = await api('/api/import-capture-dir', {
        method: 'POST',
        body: JSON.stringify({ dirPath }),
      });
      if (res.cryptoStatus) {
        state.cryptoStatus = res.cryptoStatus;
        renderCryptoStatus();
      }
      const box = $('#importResult');
      box.textContent = `抓包目录解析完成：扫描 ${res.filesScanned} 个帧，解码 ${res.decodedCount} 条，新增 ${res.addedCount} 条，更新 ${res.updatedCount} 条。`;
      box.classList.remove('hidden');
      state.page = 1;
      await refreshRecords();
      showToast(`解析目录成功：新增 ${res.addedCount} 条，更新 ${res.updatedCount} 条`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  // Diagnostics modal
  $('#refreshDiagBtn').addEventListener('click', async () => {
    const data = await api('/api/bootstrap');
    state.hosts = data.hosts || [];
    state.traffic = data.traffic || [];
    renderHosts();
    renderTraffic();
  });

  $('#hostsBody').addEventListener('click', async (e) => {
    const addHost = e.target.dataset.addHost;
    const removeHost = e.target.dataset.removeHost;
    if (addHost) {
      state.settings = (await api('/api/hosts/add', { method: 'POST', body: JSON.stringify({ host: addHost }) })).settings;
      renderSettingsForm();
      showToast(`已加入拦截：${addHost}`, 'success');
    } else if (removeHost) {
      state.settings = (await api('/api/hosts/remove', { method: 'POST', body: JSON.stringify({ host: removeHost }) })).settings;
      renderSettingsForm();
    }
  });

  $('#trafficBody').addEventListener('click', async (e) => {
    const row = e.target.closest('tr[data-traffic-id]');
    if (!row) return;
    const detail = await api(`/api/traffic/${encodeURIComponent(row.dataset.trafficId)}`);
    openDetailModal(`${detail.method} https://${detail.host}${detail.path}`, detail.preview || '(空响应)', true);
  });

  async function saveSettingsFromModal() {
    const res = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        proxyPort: Number($('#settingProxyPort').value) || 8910,
        customPriceRegex: $('#settingCustomRegex').value.trim(),
        activityKeywords: $('#settingKeywords').value.trim(),
        tsdkWasmPath: $('#settingTsdkPath').value.trim(),
        targetHosts: $('#settingTargetHosts').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        interceptAllQq: $('#settingInterceptAllQq').checked,
        saveRawLogs: $('#settingSaveRawLogs').checked,
        persistentCa: $('#settingPersistentCa').checked,
      }),
    });
    state.settings = res.settings;
    if (res.cryptoStatus) {
      state.cryptoStatus = res.cryptoStatus;
      renderCryptoStatus();
    }
    renderSettingsForm();
  }

  $('#saveSettingsBtn').addEventListener('click', async () => {
    try {
      await saveSettingsFromModal();
      showToast('设置已保存', 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#saveAndReparseBtn').addEventListener('click', async () => {
    try {
      await saveSettingsFromModal();
      const res = await api('/api/reparse', { method: 'POST' });
      if (res.cryptoStatus) {
        state.cryptoStatus = res.cryptoStatus;
        renderCryptoStatus();
      }
      await refreshRecords();
      showToast(`已重跑日志 ${res.reparsedLogs} 条（新增 ${res.addedFromLogs} / 更新 ${res.updatedRecords}）`, 'success');
    } catch (e) {
      showToast(e.message, 'error');
    }
  });

  $('#detailSearchInput').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    if (!q) {
      $('#detailModalPre').textContent = state.detailRawText;
      $('#detailSearchCount').textContent = '';
      return;
    }
    const matched = state.detailRawText.split('\n').filter((line) => line.toLowerCase().includes(q));
    $('#detailSearchCount').textContent = `命中 ${matched.length} 行`;
    $('#detailModalPre').textContent = matched.length ? matched.join('\n') : '(无匹配行)';
  });
}

bindEvents();
bootstrap().then(connectSse).catch((e) => showToast(e.message, 'error'));
