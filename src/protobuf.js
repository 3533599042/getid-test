/**
 * Lightweight zero-dependency Protobuf wire decoder and binary chunk carver.
 */

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && pos - offset < 10) {
    const byte = buf[pos];
    pos += 1;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
  }
  return null;
}

function isLikelyUtf8Text(buf) {
  if (!buf.length) return false;
  const text = buf.toString('utf8');
  if (text.includes('\uFFFD')) return false;
  let printable = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 0x20 && code <= 0x7e) ||
      code >= 0x80
    ) {
      printable += 1;
    }
  }
  return printable / text.length >= 0.9;
}

/**
 * Decode a binary Protobuf buffer into a tree of { field, wireType, value, text?, nested? }.
 * Returns null if the buffer is not valid wire format.
 */
export function decodeProtobuf(buf, maxDepth = 6, depth = 0) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || depth > maxDepth) {
    return null;
  }
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagInfo = readVarint(buf, pos);
    if (!tagInfo) return null;
    pos = tagInfo.next;
    const tag = tagInfo.value;
    const wireType = Number(tag & 7n);
    const field = Number(tag >> 3n);
    if (field <= 0 || field > 536_870_911) {
      return null;
    }

    if (wireType === 0) {
      const valInfo = readVarint(buf, pos);
      if (!valInfo) return null;
      pos = valInfo.next;
      fields.push({ field, wireType, value: valInfo.value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return null;
      const value = buf.readBigUInt64LE(pos);
      pos += 8;
      fields.push({ field, wireType, value });
    } else if (wireType === 2) {
      const lenInfo = readVarint(buf, pos);
      if (!lenInfo) return null;
      pos = lenInfo.next;
      const len = Number(lenInfo.value);
      if (!Number.isSafeInteger(len) || len < 0 || pos + len > buf.length) {
        return null;
      }
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      const entry = { field, wireType, value: slice };
      if (len > 0 && isLikelyUtf8Text(slice)) {
        entry.text = slice.toString('utf8');
      }
      if (len >= 2 && depth < maxDepth) {
        const nested = decodeProtobuf(slice, maxDepth, depth + 1);
        if (nested && nested.fields.length > 0 && nested.fields.some((f) => f.text || f.nested || f.wireType === 0)) {
          entry.nested = nested;
        }
      }
      fields.push(entry);
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return null;
      const value = buf.readUInt32LE(pos);
      pos += 4;
      fields.push({ field, wireType, value });
    } else {
      return null;
    }
  }
  return { fields, complete: pos === buf.length };
}

export function collectProtobufStringsAndInts(decoded) {
  const strings = [];
  const ints = [];
  const byField = new Map();

  function walk(node, pathPrefix) {
    if (!node || !Array.isArray(node.fields)) return;
    for (const f of node.fields) {
      const key = pathPrefix ? `${pathPrefix}.${f.field}` : String(f.field);
      if (!byField.has(f.field)) byField.set(f.field, []);
      if (f.wireType === 0 || f.wireType === 1 || f.wireType === 5) {
        const strVal = f.value.toString();
        ints.push({ field: f.field, path: key, value: strVal });
        byField.get(f.field).push({ type: 'int', value: strVal });
      }
      if (typeof f.text === 'string' && f.text.length > 0) {
        strings.push({ field: f.field, path: key, text: f.text });
        byField.get(f.field).push({ type: 'text', value: f.text });
      }
      if (f.nested) {
        walk(f.nested, key);
      }
    }
  }

  walk(decoded, '');
  return { strings, ints, byField };
}

/**
 * Carve balanced UTF-8 JSON objects, URLs, and readable text runs with byte offsets
 * out of arbitrary binary / protobuf payloads.
 */
export function carvePrintableChunks(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  const jsonObjects = [];
  const urls = [];
  const textRuns = [];

  // 1. Scan balanced JSON objects `{...}`
  let i = 0;
  while (i < text.length) {
    if (text[i] === '{') {
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      const limit = Math.min(text.length, i + 64 * 1024);
      for (let j = i; j < limit; j += 1) {
        const ch = text[j];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
        } else if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            end = j + 1;
            break;
          }
        }
      }
      if (end > i + 2) {
        const candidate = text.slice(i, end);
        if (candidate.includes(':')) {
          try {
            const parsed = JSON.parse(candidate);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              jsonObjects.push({ offset: i, end, raw: candidate, data: parsed });
              i = end;
              continue;
            }
          } catch {
            // Not valid JSON; advance one character.
          }
        }
      }
    }
    i += 1;
  }

  // 2. Extract URLs
  const urlRegex = /(?:https?|mqqapi|mqqopensdkapi):\/\/[^\s"'<>\\\x00-\x1f\uFFFD]{8,2000}/gi;
  let match;
  while ((match = urlRegex.exec(text)) !== null) {
    urls.push({ offset: match.index, end: match.index + match[0].length, url: match[0] });
  }

  // 3. Extract readable text runs (including CJK + ASCII punctuation)
  const runRegex = /[\u4e00-\u9fffA-Za-z0-9_.,:;!?'"()（）【】[\]<>/@#&=%+\-~\s]{4,}/g;
  while ((match = runRegex.exec(text)) !== null) {
    const cleaned = match[0].trim();
    if (cleaned.length >= 4 && !cleaned.includes('\uFFFD')) {
      textRuns.push({ offset: match.index, end: match.index + match[0].length, text: cleaned });
    }
  }

  return { jsonObjects, urls, textRuns };
}
