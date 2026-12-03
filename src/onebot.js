import { extractPriceFromTexts, parsePayload, unescapeCqValue } from './parser.js';

function parseAllowedGroupIds(raw) {
  if (!raw) return null;
  if (raw instanceof Set) return raw.size ? raw : null;
  const list = String(raw)
    .split(/[\s,，|;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? new Set(list) : null;
}

/**
 * Parse a OneBot v11 message event (group or private) containing Ark JSON segments
 * (`{ type: 'json', data: { data: '...' } }` or `[CQ:json,data=...]`) and text context.
 */
export function parseOneBotEvent(event, rules = {}, options = {}) {
  if (!event || typeof event !== 'object') return [];
  if (event.post_type && event.post_type !== 'message') return [];

  const allowedGroups = parseAllowedGroupIds(options.allowedGroupIds ?? rules.onebotGroupIds);
  const groupId = event.group_id !== undefined && event.group_id !== null ? String(event.group_id) : '';
  if (allowedGroups && (!groupId || !allowedGroups.has(groupId))) {
    return [];
  }

  const authorName =
    event.sender?.card?.trim() ||
    event.sender?.nickname?.trim() ||
    (event.user_id ? String(event.user_id) : '');
  const authorId = event.user_id ? String(event.user_id) : '';
  const capturedAt =
    Number.isFinite(Number(event.time)) && Number(event.time) > 1_000_000_000
      ? new Date(Number(event.time) * 1000).toISOString()
      : new Date().toISOString();

  const textParts = [];
  const cardPayloads = [];

  if (Array.isArray(event.message)) {
    for (const seg of event.message) {
      if (!seg || typeof seg !== 'object') continue;
      if (seg.type === 'text' && typeof seg.data?.text === 'string') {
        textParts.push(seg.data.text);
      } else if (seg.type === 'json' && seg.data?.data) {
        const raw = typeof seg.data.data === 'string' ? seg.data.data : JSON.stringify(seg.data.data);
        cardPayloads.push(raw);
      } else if (seg.type === 'ark' && seg.data?.data) {
        const raw = typeof seg.data.data === 'string' ? seg.data.data : JSON.stringify(seg.data.data);
        cardPayloads.push(raw);
      }
    }
  } else if (typeof event.message === 'string') {
    const cleanText = event.message.replace(/\[CQ:[^\]]+\]/g, ' ').trim();
    if (cleanText) textParts.push(cleanText);
    for (const m of event.message.matchAll(/\[CQ:(?:json|ark),data=([^\]]+)\]/g)) {
      cardPayloads.push(unescapeCqValue(m[1]));
    }
  }

  if (typeof event.raw_message === 'string') {
    if (textParts.length === 0) {
      const cleanRaw = event.raw_message.replace(/\[CQ:[^\]]+\]/g, ' ').trim();
      if (cleanRaw) textParts.push(cleanRaw);
    }
    if (cardPayloads.length === 0) {
      for (const m of event.raw_message.matchAll(/\[CQ:(?:json|ark),data=([^\]]+)\]/g)) {
        cardPayloads.push(unescapeCqValue(m[1]));
      }
    }
  }

  const postText = textParts.map((s) => s.trim()).filter(Boolean).join(' ').trim();
  const meta = {
    host: groupId ? `group:${groupId}` : `qq:${authorId || 'onebot'}`,
    path: '/onebot/message',
    sourceType: groupId ? 'onebot_group' : 'onebot_private',
    capturedAt,
  };

  const results = [];
  const inputs = cardPayloads.length > 0 ? cardPayloads : postText ? [postText] : [];

  for (const payload of inputs) {
    const parsed = parsePayload(payload, meta, rules);
    for (const r of parsed.records) {
      r.authorName = r.authorName || authorName;
      r.authorId = r.authorId || authorId;
      r.groupId = r.groupId || groupId;
      r.postTime = r.postTime || capturedAt;
      if (postText) {
        r.postText = r.postText ? `${postText} ${r.postText}` : postText;
        if (r.price === null || r.price === undefined) {
          const p = extractPriceFromTexts({
            cardTexts: [r.desc, r.title],
            postText: r.postText,
            customRegex: rules.customPriceRegex || '',
          });
          if (p.price !== null) {
            r.price = p.price;
            r.priceSource = p.priceSource;
          }
        }
      }
      results.push(r);
    }
  }

  return results;
}

/**
 * Zero-dependency OneBot v11 Forward WebSocket client (using Node v24 global WebSocket)
 * for listening to QQ Group Ark cards in real time via NapCat / LLOneBot / Lagrange.
 */
export class OneBotConnector {
  constructor(options = {}) {
    this.getSettings = options.getSettings;
    this.onRecords = options.onRecords || (() => {});
    this.onStatus = options.onStatus || (() => {});

    this.ws = null;
    this.reconnectTimer = null;
    this.manualStop = true;
    this.status = {
      connected: false,
      connecting: false,
      url: '',
      messageCount: 0,
      cardCount: 0,
      lastError: null,
    };
  }

  getStatus() {
    return { ...this.status };
  }

  #emitStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.onStatus(this.getStatus());
  }

  connect(overrideUrl, overrideToken) {
    this.disconnect({ keepCounts: true });
    const settings = this.getSettings ? this.getSettings() : {};
    const rawUrl = String(overrideUrl ?? settings.onebotWsUrl ?? '').trim();
    const token = String(overrideToken ?? settings.onebotToken ?? '').trim();

    if (!rawUrl) {
      throw new Error('请填写 OneBot WebSocket 地址（例如 ws://127.0.0.1:3001）');
    }

    let finalUrl;
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
        throw new Error('协议必须是 ws:// 或 wss://');
      }
      if (token && !u.searchParams.has('access_token')) {
        u.searchParams.set('access_token', token);
      }
      finalUrl = u.toString();
    } catch (error) {
      throw new Error(`OneBot 地址无效: ${error.message}`);
    }

    this.manualStop = false;
    this.#openSocket(finalUrl, rawUrl);
    return this.getStatus();
  }

  #openSocket(finalUrl, displayUrl) {
    if (this.manualStop) return;
    this.#emitStatus({ connected: false, connecting: true, url: displayUrl, lastError: null });

    let ws;
    try {
      ws = new globalThis.WebSocket(finalUrl);
    } catch (error) {
      this.#emitStatus({ connected: false, connecting: false, lastError: error.message });
      this.#scheduleReconnect(finalUrl, displayUrl);
      return;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.#emitStatus({ connected: true, connecting: false, lastError: null });
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      try {
        const data = typeof ev.data === 'string' ? JSON.parse(ev.data) : null;
        if (!data || data.post_type !== 'message') return;
        const settings = this.getSettings ? this.getSettings() : {};
        const records = parseOneBotEvent(data, {
          customPriceRegex: settings.customPriceRegex,
          activityKeywords: settings.activityKeywords,
          onebotGroupIds: settings.onebotGroupIds,
        });
        this.status.messageCount += 1;
        if (records.length > 0) {
          this.status.cardCount += records.length;
          this.onRecords(records);
        }
        this.#emitStatus({});
      } catch {
        // Ignore non-JSON or heartbeat payloads.
      }
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.#emitStatus({ lastError: 'WebSocket 连接失败，请确认 NapCat / LLOneBot 正向 WS 已开启' });
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.#emitStatus({ connected: false, connecting: false });
      if (!this.manualStop) {
        this.#scheduleReconnect(finalUrl, displayUrl);
      }
    });
  }

  #scheduleReconnect(finalUrl, displayUrl) {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.manualStop) {
        this.#openSocket(finalUrl, displayUrl);
      }
    }, 5000);
    this.reconnectTimer.unref?.();
  }

  disconnect({ keepCounts = false } = {}) {
    this.manualStop = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    this.#emitStatus({
      connected: false,
      connecting: false,
      ...(keepCounts ? {} : { lastError: null }),
    });
    return this.getStatus();
  }
}
