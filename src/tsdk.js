import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export const TSDK_VERSION = 'v3.9.0.1794737607';
export const TSDK_SHA256 = 'ab6eb0f0ee86ce8984b0c37a481ff51e7722961ff0b50a9f91e2fa9ff351ce74';
export const TSDK_GAME_ID = 3167;
export const TSDK_APP_KEY = '0';
export const QQ_APP_ID = '1112386029';
export const QQ_USER_DATA_PATH = 'qqfile://usr/';
export const QQ_DEVICE_TEXT = 'windows;windows;windows 10.0;0;';
export const MERGED_DATA_KEY = 1871261153;
export const MERGED_DATA_METADATA = [67371008, 404];
export const RUNTIME_TABLE = Buffer.from([
  93, 86, 110, 34, 65, 129, 8, 113, 53, 192, 121, 32, 86, 162, 255, 139,
  217, 70, 223, 0, 45, 176, 85, 103, 234, 116, 120, 194, 206, 7, 176, 222,
  56, 6, 161, 159, 154, 231, 93, 229, 39, 107, 197, 136, 167, 52, 155, 228,
  209, 117, 218, 8, 107, 241, 32, 62, 53, 200, 238,
]);

/**
 * Locate `tsdk.wasm` across app-local directories and sibling workspaces.
 */
export function findDefaultTsdkWasmPath(projectRoot = process.cwd(), customPath = '') {
  const candidates = [];
  if (customPath && String(customPath).trim()) {
    const resolvedCustom = path.resolve(String(customPath).trim());
    try {
      if (fs.existsSync(resolvedCustom) && fs.statSync(resolvedCustom).isDirectory()) {
        candidates.push(path.join(resolvedCustom, 'tsdk.wasm'));
        candidates.push(path.join(resolvedCustom, 'tsdk-wx.wasm'));
      } else {
        candidates.push(resolvedCustom);
      }
    } catch {
      candidates.push(resolvedCustom);
    }
  }
  if (projectRoot) {
    candidates.push(path.join(projectRoot, 'assets', 'tsdk.wasm'));
    candidates.push(path.join(projectRoot, 'tsdk.wasm'));
    candidates.push(path.join(projectRoot, 'data', 'tsdk.wasm'));
    candidates.push(path.join(projectRoot, 'assets', 'tsdk-wx.wasm'));
    candidates.push(path.join(projectRoot, 'tsdk-wx.wasm'));
    candidates.push(path.join(projectRoot, 'data', 'tsdk-wx.wasm'));
    candidates.push(path.resolve(projectRoot, '..', 'qq-farm-bot', 'core', 'src', 'utils', 'tsdk.wasm'));
    candidates.push(path.resolve(projectRoot, '..', 'qq-farm-bot', 'core', 'src', 'utils', 'tsdk-wx.wasm'));
    candidates.push(path.resolve(projectRoot, '..', 'qq-farm-code-helper', 'work', 'upstream', 'core', 'src', 'utils', 'tsdk.wasm'));
  }

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return '';
}

/**
 * Pure Node.js offline WebAssembly decryptor for QQ Classic Farm's `tsdk.wasm`.
 * Executes only stateless buffer decryption (`ca`) with zero network calls and zero disk writes.
 */
export class TsdkDecryptor {
  constructor(options = {}) {
    this.projectRoot = options.projectRoot || process.cwd();
    this.customWasmPath = options.wasmPath || '';
    this.memory = null;
    this.exports = null;
    this.initPromise = null;
    this.ready = false;
    this.wasmPath = '';
    this.wasmSha256 = '';
    this.error = null;
  }

  isReady() {
    return Boolean(this.ready && this.exports && this.memory);
  }

  getStatus() {
    const resolvedPath = this.wasmPath || findDefaultTsdkWasmPath(this.projectRoot, this.customWasmPath);
    return {
      ready: this.isReady(),
      available: Boolean(resolvedPath),
      wasmPath: resolvedPath || '',
      wasmSha256: this.wasmSha256 || '',
      error: this.error,
    };
  }

  #view() {
    if (!this.memory) throw new Error('TSDK 内存尚未初始化');
    return new Uint8Array(this.memory.buffer);
  }

  #ensureBounds(ptr, length) {
    const size = this.memory ? this.memory.buffer.byteLength : 0;
    if (!Number.isInteger(ptr) || !Number.isInteger(length) || ptr < 0 || length < 0 || ptr + length > size) {
      throw new RangeError(`TSDK 内存越界: ptr=${ptr}, length=${length}, size=${size}`);
    }
  }

  #readCString(ptr, maxLength = 1024 * 1024) {
    if (!ptr) return '';
    const view = this.#view();
    this.#ensureBounds(ptr, 1);
    const limit = Math.min(view.length, ptr + maxLength);
    let end = ptr;
    while (end < limit && view[end] !== 0) end += 1;
    if (end >= limit) throw new Error('TSDK 字符串未正常终止');
    return Buffer.from(view.subarray(ptr, end)).toString('utf8');
  }

  #writeCString(value, ptr, capacity) {
    const data = Buffer.from(String(value ?? ''), 'utf8');
    if (!ptr || capacity <= data.length) return 0;
    this.#ensureBounds(ptr, capacity);
    const view = this.#view();
    view.set(data, ptr);
    view[ptr + data.length] = 0;
    return ptr;
  }

  #writeBytes(value, ptr, capacity) {
    const data = Buffer.from(value || []);
    if (!ptr || capacity < data.length) return 0;
    this.#ensureBounds(ptr, capacity);
    this.#view().set(data, ptr);
    return data.length;
  }

  #alloc(length) {
    if (!this.exports) throw new Error('TSDK 尚未初始化');
    const size = Math.max(1, Math.floor(Number(length) || 0));
    const ptr = this.exports.A(size);
    if (!ptr) throw new Error(`TSDK 分配内存失败: ${size}`);
    this.#ensureBounds(ptr, size);
    return ptr;
  }

  #allocBytes(value) {
    const data = Buffer.from(value || []);
    const ptr = this.#alloc(data.length || 1);
    if (data.length) this.#view().set(data, ptr);
    return { ptr, length: data.length };
  }

  #allocCString(value) {
    const data = Buffer.from(String(value), 'utf8');
    const ptr = this.#alloc(data.length + 1);
    const view = this.#view();
    view.set(data, ptr);
    view[ptr + data.length] = 0;
    return { ptr, length: data.length };
  }

  #free(ptr) {
    if (ptr && this.exports) {
      this.exports.B(ptr);
    }
  }

  #createImports() {
    return {
      a: {
        a: (exprPtr, filePtr, line, funcPtr) => {
          const expr = this.#readCString(exprPtr);
          const file = this.#readCString(filePtr) || 'unknown';
          const func = this.#readCString(funcPtr);
          throw new Error(`TSDK assertion: ${expr} at ${file}:${line} ${func}`);
        },
        b: () => 0,
        c: (ptr, capacity) => {
          const stack = new Error('TSDK JavaScript 调用栈').stack || '';
          return this.#writeCString(stack, ptr, capacity) ? Buffer.byteLength(stack, 'utf8') + 1 : 0;
        },
        d: (ptr, capacity) => this.#writeCString(TSDK_VERSION, ptr, capacity),
        e: () => 0,
        f: () => {},
        g: () => 0,
        h: (clockId, _low, _high, outputPtr) => {
          if (clockId < 0 || clockId > 3) return 28;
          const value = Math.round((clockId === 0 ? Date.now() : performance.now()) * 1e6);
          this.#ensureBounds(outputPtr, 8);
          const view = new Uint32Array(this.memory.buffer);
          view[outputPtr >> 2] = value >>> 0;
          view[(outputPtr + 4) >> 2] = Math.floor(value / 0x100000000) >>> 0;
          return 0;
        },
        i: (ptr, capacity) => this.#writeCString(QQ_USER_DATA_PATH, ptr, capacity),
        j: (ptr, capacity) => this.#writeCString(QQ_DEVICE_TEXT, ptr, capacity),
        k: (ptr, capacity) => this.#writeBytes(RUNTIME_TABLE, ptr, capacity),
        l: () => 0,
        m: (ptr, capacity) => this.#writeCString(QQ_APP_ID, ptr, capacity),
        n: (ptr, capacity) => this.#writeCString(QQ_APP_ID, ptr, capacity),
        o: () => {},
        p: () => 0,
        q: (outputPtr) => {
          this.#ensureBounds(outputPtr, 4);
          new Int32Array(this.memory.buffer)[outputPtr >> 2] = Math.floor(Date.now() / 1000);
          return 1;
        },
        r: (size) => {
          throw new Error(`TSDK 内存扩展失败: ${size}`);
        },
        s: () => Date.now(),
        t: () => 0,
        u: () => {
          throw new Error('TSDK aborted');
        },
        v: () => 0,
      },
    };
  }

  async init(overridePath) {
    if (overridePath !== undefined) {
      const normalizedOverride = String(overridePath || '').trim();
      if (normalizedOverride !== this.customWasmPath) {
        this.customWasmPath = normalizedOverride;
        this.ready = false;
        this.exports = null;
        this.memory = null;
        this.wasmPath = '';
        this.wasmSha256 = '';
        this.initPromise = null;
        this.error = null;
      }
    }

    if (this.isReady()) return true;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const resolvedPath = findDefaultTsdkWasmPath(this.projectRoot, this.customWasmPath);
        if (!resolvedPath) {
          this.ready = false;
          this.error = '未找到 tsdk.wasm';
          return false;
        }

        const wasmBytes = await fs.promises.readFile(resolvedPath);
        if (
          wasmBytes.length < 8 ||
          wasmBytes[0] !== 0x00 ||
          wasmBytes[1] !== 0x61 ||
          wasmBytes[2] !== 0x73 ||
          wasmBytes[3] !== 0x6d
        ) {
          throw new Error('TSDK 文件不是有效的 WebAssembly 模块');
        }
        const hash = crypto.createHash('sha256').update(wasmBytes).digest('hex');

        const { instance } = await WebAssembly.instantiate(wasmBytes, this.#createImports());
        const exports = instance.exports;
        this.exports = exports;
        this.memory = exports.w;
        if (!(this.memory instanceof WebAssembly.Memory)) {
          throw new Error('TSDK memory 导出不兼容');
        }
        for (const name of ['x', 'A', 'B', 'G', 'ba', 'ca']) {
          if (typeof exports[name] !== 'function') {
            throw new Error(`TSDK 缺少导出: ${name}`);
          }
        }

        const decryptSegment = exports.__mergewasm_shared____wasm_decrypt_strings;
        const decryptAllData = exports.decrypt_all_data;
        if (typeof decryptSegment === 'function' && typeof decryptAllData === 'function') {
          const [metadataPtr, metadataLength] = MERGED_DATA_METADATA;
          this.#ensureBounds(metadataPtr, metadataLength);
          decryptSegment(metadataPtr, metadataLength, MERGED_DATA_KEY);
          decryptAllData();
        }
        exports.x();

        const appKey = this.#allocCString(TSDK_APP_KEY);
        try {
          exports.G(TSDK_GAME_ID, appKey.ptr);
        } finally {
          this.#free(appKey.ptr);
        }

        const probe = Buffer.from('tsdk-self-test-probe');
        const encBuf = this.#runTransformUnchecked(probe, false);
        const decBuf = this.#runTransformUnchecked(encBuf, true);
        if (!decBuf.equals(probe) || encBuf.equals(probe)) {
          throw new Error('TSDK 加解密自检失败，请确认使用的是兼容的 tsdk.wasm');
        }

        this.wasmPath = resolvedPath;
        this.wasmSha256 = hash;
        this.ready = true;
        this.error = null;
        return true;
      } catch (error) {
        this.ready = false;
        this.exports = null;
        this.memory = null;
        this.initPromise = null;
        this.error = error?.message || String(error);
        return false;
      }
    })();

    return this.initPromise;
  }

  #runTransformUnchecked(value, decrypt) {
    const input = this.#allocBytes(value);
    try {
      (decrypt ? this.exports.ca : this.exports.ba)(input.ptr, input.length);
      this.#ensureBounds(input.ptr, input.length);
      return Buffer.from(this.#view().subarray(input.ptr, input.ptr + input.length));
    } finally {
      this.#free(input.ptr);
    }
  }

  #transform(value, decrypt) {
    if (!this.isReady()) {
      throw new Error('TSDK 尚未就绪');
    }
    return this.#runTransformUnchecked(value, decrypt);
  }

  decryptBuffer(buffer) {
    return this.#transform(buffer, true);
  }

  encryptBuffer(buffer) {
    return this.#transform(buffer, false);
  }
}
