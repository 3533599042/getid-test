import crypto from 'node:crypto';
import { decodeArkBizParam } from './parser.js';
import { decodeProtobuf } from './protobuf.js';

export const SWEET_POTATO_ACTIVITY_ID = '2026111708';
export const SWEET_POTATO_SHOP_OPERATE_TYPE = '92';
export const SWEET_POTATO_SELL_OPERATE_TYPE = '93';

export function isHostQuotaExhaustedError(errMsg) {
  const msg = String(errMsg || '').trim();
  if (!msg) return false;
  const hasHostHint = /(?:对方|好友|铺子|收购|额度|上限|已满|售罄)/.test(msg);
  const isBuyerShortage = /(?:拥有|自身|背包|当前|你的?).{0,6}(?:蜜薯|数量|道具).{0,4}不足/.test(msg);
  if (isBuyerShortage && !hasHostHint) {
    return false;
  }
  return /(?:已满|售罄|额度|上限|不可收购|收购.*满|已关闭|已结束|失效|过期)/.test(msg);
}

export const DECRYPT_TARGET_METHODS = new Set([
  'gamepb.userpb.UserService.PlayerLogin',
  'gamepb.userpb.UserService.ReportArkClick',
  'gamepb.activitypb.ActivityService.Operate',
]);

function boundedSet(map, key, value, maxSize) {
  if (!key) return;
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function getField(decoded, fieldNum, wireType) {
  if (!decoded || !Array.isArray(decoded.fields)) return undefined;
  return decoded.fields.find((f) => f.field === fieldNum && (wireType === undefined || f.wireType === wireType));
}

function getVarintString(decoded, fieldNum) {
  const f = getField(decoded, fieldNum, 0);
  return f ? f.value.toString() : '';
}

function getVarintNumber(decoded, fieldNum) {
  const f = getField(decoded, fieldNum, 0);
  return f ? Number(f.value) : null;
}

function getText(decoded, fieldNum) {
  const f = getField(decoded, fieldNum, 2);
  if (!f) return '';
  if (typeof f.text === 'string') return f.text;
  return Buffer.isBuffer(f.value) ? f.value.toString('utf8') : '';
}

function getBytes(decoded, fieldNum) {
  const f = getField(decoded, fieldNum, 2);
  return f && Buffer.isBuffer(f.value) ? f.value : null;
}

/**
 * Decode Sweet Potato `ark_biz_param` bytes:
 * field 1 = activity_id, field 2 = gid, field 3 = ark_token (UUID),
 * with fallback to generic `decodeArkBizParam`.
 */
export function decodeSweetPotatoArkBizParam(buf) {
  const result = {
    activity_id: '',
    gid: '',
    ark_token: '',
    ark_biz_param: Buffer.isBuffer(buf) ? buf.toString('base64') : '',
  };
  if (!Buffer.isBuffer(buf) || buf.length === 0) return result;

  const decoded = decodeProtobuf(buf, 2, 0);
  if (decoded && decoded.complete) {
    const act = getVarintString(decoded, 1);
    const gid = getVarintString(decoded, 2);
    const tok = getText(decoded, 3).trim();
    if (/^\d{4,20}$/.test(gid) && tok.length >= 6) {
      result.activity_id = act;
      result.gid = gid;
      result.ark_token = tok;
      return result;
    }
  }

  const fallback = decodeArkBizParam(buf);
  result.activity_id = fallback.activity_id || '';
  result.gid = fallback.host_gid || '';
  result.ark_token = fallback.ark_token || '';
  return result;
}

/**
 * Parse outer `gatepb.Message` envelope without recursively parsing encrypted `body` bytes.
 */
export function parseGateMessage(rawBuf) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length < 4) return null;
  const outer = decodeProtobuf(rawBuf, 0, 0);
  if (!outer || !outer.complete) return null;

  const metaBytes = getBytes(outer, 1);
  if (!metaBytes || metaBytes.length === 0) return null;
  const metaDecoded = decodeProtobuf(metaBytes, 0, 0);
  if (!metaDecoded || !metaDecoded.complete) return null;

  const service = getText(metaDecoded, 1);
  const method = getText(metaDecoded, 2);
  if (!service || !method) return null;

  const msgType = getVarintNumber(metaDecoded, 3) ?? 0;
  const seq = getVarintString(metaDecoded, 4) || '0';
  const errCode = getVarintString(metaDecoded, 6);
  const errMsg = getText(metaDecoded, 7);
  const body = getBytes(outer, 2) || Buffer.alloc(0);

  return {
    service,
    method,
    fullMethod: `${service}.${method}`,
    msgType,
    seq,
    errCode,
    errMsg,
    body,
  };
}

function buildGameWsRecord(cred, shopInfo, meta = {}, hostInfo = null) {
  const gid = cred?.gid || shopInfo?.gid || hostInfo?.gid || '';
  const arkToken = cred?.ark_token || '';
  const arkBizParam = cred?.ark_biz_param || '';
  const capturedAt = meta.capturedAt || new Date().toISOString();
  const hasVerifiedShop = Boolean(shopInfo && shopInfo.price !== null && shopInfo.price !== undefined);
  const authorName = shopInfo?.authorName || hostInfo?.authorName || '';
  const hostLevel = shopInfo?.hostLevel ?? hostInfo?.hostLevel ?? null;
  const title = shopInfo?.title || (authorName ? `${authorName} 的铺子` : '');
  const desc =
    shopInfo?.desc ||
    (authorName
      ? `游戏内解析铺子 · ${authorName}${hostLevel ? ` (Lv.${hostLevel})` : ''}`
      : gid
        ? `游戏内解析铺子 (${gid})`
        : '');
  const idSeed = [gid, arkToken, arkBizParam, 'game_ws'].join('|');
  const id = crypto.createHash('sha1').update(idSeed).digest('hex').slice(0, 16);

  return {
    id,
    gid,
    ark_token: arkToken,
    ark_biz_param: arkBizParam,
    activity_id: cred?.activity_id || SWEET_POTATO_ACTIVITY_ID,
    share_key: cred?.share_key || '',
    app_id: '1112386029',
    shortCode: '',
    credentialKind: gid && arkToken ? 'gid_token' : 'biz_param',
    credentialValid: Boolean((gid && arkToken) || arkBizParam),
    miniAppName: 'QQ经典农场',
    channelName: '游戏实时解密',
    groupId: '',
    price: hasVerifiedShop ? shopInfo.price : null,
    priceSource: hasVerifiedShop ? 'game_verified' : null,
    remainingQuota: hasVerifiedShop ? shopInfo.remainingQuota : null,
    hostLevel,
    title,
    desc,
    authorName,
    authorId: '',
    postText: '',
    postTime: '',
    feedId: '',
    shareUrl: '',
    rawCardJson: '',
    activityMatched: true,
    sourceHost: meta.host || 'gate-obt.nqf.qq.com',
    sourcePath: '/prod/ws',
    sourceType: 'game_ws',
    capturedAt,
    lastSeenAt: capturedAt,
  };
}

/**
 * Stateful passive decoder for QQ Classic Farm WebSocket frames (`gatepb.Message`).
 * Decrypts SEND frames containing sweet-potato share credentials and pairs them with
 * plaintext RECV `ActivityService.Operate (op=92)` responses for verified price & quota.
 */
export class GameProtocolDecoder {
  constructor(tsdkDecryptor = null) {
    this.tsdk = tsdkDecryptor;
    this.pendingOperateBySeq = new Map();
    this.pendingSellBySeq = new Map();
    this.latestCredByGid = new Map();
    this.latestShopByGid = new Map();
    this.latestHostByGid = new Map();
  }

  resetSession() {
    this.pendingOperateBySeq.clear();
    this.pendingSellBySeq.clear();
  }

  decodeFrame(rawBuf, meta = {}) {
    const empty = {
      handled: false,
      decrypted: false,
      method: '',
      msgType: 0,
      seq: '',
      records: [],
      shopUpdate: null,
      hostUpdate: null,
      quotaUpdate: null,
    };
    const gate = parseGateMessage(rawBuf);
    if (!gate) return empty;

    const { fullMethod, msgType, seq, body } = gate;

    // 1. SEND frames (encrypted via tsdk.wasm)
    if (msgType === 1 && DECRYPT_TARGET_METHODS.has(fullMethod) && body.length > 0) {
      if (!this.tsdk || !this.tsdk.isReady()) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      let plain;
      try {
        plain = this.tsdk.decryptBuffer(body);
      } catch {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const decodedBody = decodeProtobuf(plain, 2, 0);
      if (!decodedBody) {
        return { ...empty, handled: true, decrypted: true, method: fullMethod, msgType, seq };
      }

      let sharerGid = '';
      let shareKey = '';
      let arkBizBuf = null;
      let operateType = '';
      let sellCount = 0;

      if (fullMethod === 'gamepb.userpb.UserService.PlayerLogin') {
        sharerGid = getVarintString(decodedBody, 1);
        shareKey = getText(decodedBody, 7);
        arkBizBuf = getBytes(decodedBody, 12);
      } else if (fullMethod === 'gamepb.userpb.UserService.ReportArkClick') {
        sharerGid = getVarintString(decodedBody, 1);
        shareKey = getText(decodedBody, 5);
        arkBizBuf = getBytes(decodedBody, 7);
      } else if (fullMethod === 'gamepb.activitypb.ActivityService.Operate') {
        const activityId = getVarintString(decodedBody, 1);
        operateType = getVarintString(decodedBody, 2);
        if (activityId === SWEET_POTATO_ACTIVITY_ID && operateType === SWEET_POTATO_SHOP_OPERATE_TYPE) {
          const f192Buf = getBytes(decodedBody, 192);
          const f192 = f192Buf ? decodeProtobuf(f192Buf, 1, 0) : null;
          if (f192) {
            sharerGid = getVarintString(f192, 1);
            arkBizBuf = getBytes(f192, 2);
          }
        } else if (activityId === SWEET_POTATO_ACTIVITY_ID && operateType === SWEET_POTATO_SELL_OPERATE_TYPE) {
          const f193Buf = getBytes(decodedBody, 193);
          const f193 = f193Buf ? decodeProtobuf(f193Buf, 1, 0) : null;
          if (f193) {
            sharerGid = getVarintString(f193, 1);
            sellCount = getVarintNumber(f193, 2) ?? 0;
            arkBizBuf = getBytes(f193, 3);
          }
        }
      }

      const biz = arkBizBuf && arkBizBuf.length > 0 ? decodeSweetPotatoArkBizParam(arkBizBuf) : null;
      const gid = biz?.gid || sharerGid;
      const cred =
        gid && biz?.ark_token
          ? {
              gid,
              ark_token: biz.ark_token,
              ark_biz_param: biz.ark_biz_param,
              activity_id: biz.activity_id || SWEET_POTATO_ACTIVITY_ID,
              share_key: shareKey,
            }
          : null;

      if (cred) {
        boundedSet(this.latestCredByGid, cred.gid, cred, 2000);
      }

      if (fullMethod === 'gamepb.activitypb.ActivityService.Operate' && seq) {
        if (operateType === SWEET_POTATO_SHOP_OPERATE_TYPE && (cred || gid)) {
          boundedSet(this.pendingOperateBySeq, seq, { gid, cred }, 500);
        } else if (operateType === SWEET_POTATO_SELL_OPERATE_TYPE && gid) {
          boundedSet(this.pendingSellBySeq, seq, { gid, sellCount, cred }, 500);
        }
      }

      if (!cred) {
        return { ...empty, handled: true, decrypted: true, method: fullMethod, msgType, seq };
      }

      const existingShop = this.latestShopByGid.get(cred.gid) || null;
      const existingHost = this.latestHostByGid.get(cred.gid) || null;
      const record = buildGameWsRecord(cred, existingShop, meta, existingHost);
      return {
        ...empty,
        handled: true,
        decrypted: true,
        method: fullMethod,
        msgType,
        seq,
        records: [record],
      };
    }

    // 2. RECV frame for ActivityService.Operate (op=92 / op=93 / quota errors, plaintext protobuf)
    if (msgType === 2 && fullMethod === 'gamepb.activitypb.ActivityService.Operate') {
      if (gate.errCode && gate.errCode !== '0') {
        const pendingSell = seq ? this.pendingSellBySeq.get(seq) : null;
        if (seq && pendingSell) this.pendingSellBySeq.delete(seq);
        const pendingOp = seq ? this.pendingOperateBySeq.get(seq) : null;
        if (seq && pendingOp) this.pendingOperateBySeq.delete(seq);

        const targetGid = pendingSell?.gid || pendingOp?.gid || pendingOp?.cred?.gid || '';
        if (targetGid && isHostQuotaExhaustedError(gate.errMsg)) {
          const capturedAt = meta.capturedAt || new Date().toISOString();
          const prevShop = this.latestShopByGid.get(targetGid);
          if (prevShop) {
            boundedSet(
              this.latestShopByGid,
              targetGid,
              {
                ...prevShop,
                remainingQuota: 0,
                desc: `以薯换福 · 实测收购价 ${prevShop.price} 币 · 还可收购 0 个`,
                capturedAt,
              },
              2000,
            );
          }
          return {
            ...empty,
            handled: true,
            method: fullMethod,
            msgType,
            seq,
            quotaUpdate: {
              gid: targetGid,
              remainingQuota: 0,
              reason: gate.errMsg,
              capturedAt,
            },
          };
        }
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      if (body.length === 0) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const decodedBody = decodeProtobuf(body, 2, 0);
      if (!decodedBody) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const activityId = getVarintString(decodedBody, 1);
      const operateType = getVarintString(decodedBody, 2);
      if (activityId !== SWEET_POTATO_ACTIVITY_ID) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      if (operateType === SWEET_POTATO_SELL_OPERATE_TYPE) {
        const pendingSell = seq ? this.pendingSellBySeq.get(seq) : null;
        if (seq && pendingSell) this.pendingSellBySeq.delete(seq);
        if (pendingSell?.gid && pendingSell.sellCount > 0) {
          const capturedAt = meta.capturedAt || new Date().toISOString();
          const prevShop = this.latestShopByGid.get(pendingSell.gid);
          if (prevShop && prevShop.remainingQuota !== null && prevShop.remainingQuota !== undefined) {
            const nextQuota = Math.max(0, prevShop.remainingQuota - pendingSell.sellCount);
            boundedSet(
              this.latestShopByGid,
              pendingSell.gid,
              {
                ...prevShop,
                remainingQuota: nextQuota,
                desc: `以薯换福 · 实测收购价 ${prevShop.price} 币 · 还可收购 ${nextQuota} 个`,
                capturedAt,
              },
              2000,
            );
          }
          return {
            ...empty,
            handled: true,
            method: fullMethod,
            msgType,
            seq,
            quotaUpdate: {
              gid: pendingSell.gid,
              delta: -pendingSell.sellCount,
              capturedAt,
            },
          };
        }
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      if (operateType !== SWEET_POTATO_SHOP_OPERATE_TYPE) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const f192Buf = getBytes(decodedBody, 192);
      const f192 = f192Buf ? decodeProtobuf(f192Buf, 0, 0) : null;
      const shopPayloadBuf = f192 ? getBytes(f192, 1) : null;
      const shopPayload = shopPayloadBuf ? decodeProtobuf(shopPayloadBuf, 0, 0) : null;
      if (!shopPayload) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const partA = getVarintNumber(shopPayload, 1) ?? 0;
      const partB = getVarintNumber(shopPayload, 2) ?? 0;
      const verifiedPrice = partA + partB;
      const remainingQuota = getVarintNumber(shopPayload, 3) ?? 0;

      const hostBuf = getBytes(shopPayload, 4);
      const hostInfo = hostBuf ? decodeProtobuf(hostBuf, 0, 0) : null;
      const hostGid = hostInfo ? getVarintString(hostInfo, 1) : '';
      const hostName = hostInfo ? getText(hostInfo, 2).trim() : '';
      const hostLevel = hostInfo ? getVarintNumber(hostInfo, 4) : null;

      const pendingOp = seq ? this.pendingOperateBySeq.get(seq) : null;
      if (seq && pendingOp) {
        this.pendingOperateBySeq.delete(seq);
      }
      let cred = pendingOp?.cred || (pendingOp?.ark_token ? pendingOp : null);
      const resolvedGid = hostGid || pendingOp?.gid || cred?.gid || '';
      if (!cred && resolvedGid) {
        cred = this.latestCredByGid.get(resolvedGid) || null;
      }

      if (!resolvedGid || verifiedPrice <= 0) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const shopUpdate = {
        gid: resolvedGid,
        price: verifiedPrice,
        priceSource: 'game_verified',
        remainingQuota,
        authorName: hostName,
        hostLevel,
        title: `${hostName || resolvedGid} 的铺子`,
        desc: `以薯换福 · 实测收购价 ${verifiedPrice} 币 · 还可收购 ${remainingQuota} 个`,
        capturedAt: meta.capturedAt || new Date().toISOString(),
      };
      boundedSet(this.latestShopByGid, resolvedGid, shopUpdate, 2000);

      const records = cred ? [buildGameWsRecord(cred, shopUpdate, meta)] : [];
      return {
        ...empty,
        handled: true,
        method: fullMethod,
        msgType,
        seq,
        records,
        shopUpdate,
      };
    }

    // 3. RECV frame for VisitService.Enter (plaintext protobuf -> host name & level for low-level accounts)
    if (msgType === 2 && fullMethod === 'gamepb.visitpb.VisitService.Enter' && body.length > 0) {
      const decodedBody = decodeProtobuf(body, 1, 0);
      const basicBuf = decodedBody ? getBytes(decodedBody, 1) : null;
      const basic = basicBuf ? decodeProtobuf(basicBuf, 0, 0) : null;
      if (!basic) {
        return { ...empty, handled: true, method: fullMethod, msgType, seq };
      }

      const hostGid = getVarintString(basic, 1);
      const hostName = getText(basic, 2).trim();
      const hostLevel = getVarintNumber(basic, 3);
      if (hostGid && (hostName || hostLevel !== null)) {
        const hostUpdate = {
          gid: hostGid,
          authorName: hostName,
          hostLevel,
          title: hostName ? `${hostName} 的铺子` : '',
          desc: hostName ? `游戏内解析铺子 · ${hostName}${hostLevel ? ` (Lv.${hostLevel})` : ''}` : '',
          capturedAt: meta.capturedAt || new Date().toISOString(),
        };
        boundedSet(this.latestHostByGid, hostGid, hostUpdate, 2000);

        const cred = this.latestCredByGid.get(hostGid) || null;
        const hasShop = this.latestShopByGid.has(hostGid);
        const records = cred && !hasShop ? [buildGameWsRecord(cred, null, meta, hostUpdate)] : [];
        return {
          ...empty,
          handled: true,
          method: fullMethod,
          msgType,
          seq,
          records,
          hostUpdate,
        };
      }
      return { ...empty, handled: true, method: fullMethod, msgType, seq };
    }

    return { ...empty, handled: fullMethod.startsWith('gamepb.'), method: fullMethod, msgType, seq };
  }
}
