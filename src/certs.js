import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { runPowerShell, utf8Base64 } from './windows.js';

export const DEFAULT_CA_COMMON_NAME = 'QQ Channel Share Helper Local CA';
const MAX_HOST_CACHE = 256;

// --- Minimal ASN.1 DER encoder ---

export function derLength(length) {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

export function derSequence(...items) {
  return derTag(0x30, Buffer.concat(items));
}

export function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

export function derBoolean(value) {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

export function derNull() {
  return Buffer.from([0x05, 0x00]);
}

export function derInteger(value) {
  let buf;
  if (typeof value === 'number' || typeof value === 'bigint') {
    let v = BigInt(value);
    if (v === 0n) {
      buf = Buffer.from([0x00]);
    } else {
      const hex = v.toString(16);
      buf = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
    }
  } else {
    buf = Buffer.from(value);
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0x00) {
    start += 1;
  }
  buf = buf.subarray(start);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

export function derBitString(content, unusedBits = 0) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

export function derOctetString(content) {
  return derTag(0x04, content);
}

export function derOid(oidString) {
  const parts = oidString.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    if (val < 128) {
      out.push(val);
    } else {
      const stack = [];
      stack.push(val & 0x7f);
      val >>>= 7;
      while (val > 0) {
        stack.push((val & 0x7f) | 0x80);
        val >>>= 7;
      }
      while (stack.length) {
        out.push(stack.pop());
      }
    }
  }
  return derTag(0x06, Buffer.from(out));
}

export function derUtf8String(text) {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

export function derIa5String(text) {
  return derTag(0x16, Buffer.from(text, 'ascii'));
}

export function derUtcTime(date) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const yy = pad2(date.getUTCFullYear() % 100);
  const mm = pad2(date.getUTCMonth() + 1);
  const dd = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mi = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

export function derExplicit(index, inner) {
  return derTag(0xa0 | index, inner);
}

// OIDs
const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
const OID_SHA256_WITH_RSA = '1.2.840.113549.1.1.11';
const OID_COMMON_NAME = '2.5.4.3';
const OID_ORG_NAME = '2.5.4.10';
const OID_SUBJECT_KEY_ID = '2.5.29.14';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_AUTHORITY_KEY_ID = '2.5.29.35';
const OID_EXT_KEY_USAGE = '2.5.29.37';
const OID_SERVER_AUTH = '1.3.6.1.5.5.7.3.1';

const ALG_SHA256_RSA = derSequence(derOid(OID_SHA256_WITH_RSA), derNull());

function derName(commonName, orgName = 'QQ Channel Share Helper') {
  const rdns = [
    derSet(derSequence(derOid(OID_ORG_NAME), derUtf8String(orgName))),
    derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8String(commonName))),
  ];
  return derSequence(...rdns);
}

function derExtension(oid, valueDer, critical = false) {
  const items = [derOid(oid)];
  if (critical) {
    items.push(derBoolean(true));
  }
  items.push(derOctetString(valueDer));
  return derSequence(...items);
}

function extractSpkiSubjectPublicKeyBytes(spkiDer) {
  // Parse outer SEQUENCE -> skip AlgorithmIdentifier -> read BIT STRING content (skip unused bits byte).
  let pos = 0;
  const readLen = (buf, offset) => {
    const first = buf[offset];
    if (first < 0x80) return { len: first, next: offset + 1 };
    const count = first & 0x7f;
    let len = 0;
    for (let i = 0; i < count; i += 1) {
      len = (len << 8) | buf[offset + 1 + i];
    }
    return { len, next: offset + 1 + count };
  };
  if (spkiDer[pos] !== 0x30) throw new Error('Invalid SPKI');
  pos = readLen(spkiDer, pos + 1).next;
  // AlgorithmIdentifier SEQUENCE
  if (spkiDer[pos] !== 0x30) throw new Error('Invalid SPKI AlgorithmIdentifier');
  const alg = readLen(spkiDer, pos + 1);
  pos = alg.next + alg.len;
  // subjectPublicKey BIT STRING
  if (spkiDer[pos] !== 0x03) throw new Error('Invalid SPKI BIT STRING');
  const bit = readLen(spkiDer, pos + 1);
  return spkiDer.subarray(bit.next + 1, bit.next + bit.len);
}

function computeSki(publicKeyObject) {
  const spkiDer = publicKeyObject.export({ type: 'spki', format: 'der' });
  const keyBits = extractSpkiSubjectPublicKeyBytes(spkiDer);
  return crypto.createHash('sha1').update(keyBits).digest();
}

function derToPem(der, label) {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function positiveRandomSerial() {
  const bytes = crypto.randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return bytes;
}

function buildSanExtensionValue(hostname) {
  const ipKind = net.isIP(hostname);
  if (ipKind === 4) {
    const octets = Buffer.from(hostname.split('.').map(Number));
    return derSequence(derTag(0x87, octets));
  }
  if (ipKind === 6) {
    // Fallback to DNS if IPv6 literal parsing not expanded, or expand basic IPv6
    return derSequence(derTag(0x82, Buffer.from(hostname, 'ascii')));
  }
  const names = [derTag(0x82, Buffer.from(hostname, 'ascii'))];
  return derSequence(...names);
}

function signTbsCertificate(tbsDer, signingKeyObject) {
  const signature = crypto.sign('sha256', tbsDer, signingKeyObject);
  return derSequence(tbsDer, ALG_SHA256_RSA, derBitString(signature, 0));
}

/**
 * Generate a self-signed RSA-2048 X.509 v3 Root CA in pure Node.js.
 */
export function generateCaMaterial(commonName = DEFAULT_CA_COMMON_NAME) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });

  const now = Date.now();
  const notBefore = new Date(now - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now + 365 * 24 * 60 * 60 * 1000);
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const caSki = computeSki(publicKey);
  const subject = derName(commonName);

  // keyUsage: digitalSignature (bit 0 = 0x80) | keyCertSign (bit 5 = 0x04) | cRLSign (bit 6 = 0x02) -> 0x86, 1 unused bit
  const keyUsageBitString = derBitString(Buffer.from([0x86]), 1);
  const basicConstraints = derSequence(derBoolean(true));

  const extensions = derSequence(
    derExtension(OID_BASIC_CONSTRAINTS, basicConstraints, true),
    derExtension(OID_KEY_USAGE, keyUsageBitString, true),
    derExtension(OID_SUBJECT_KEY_ID, derOctetString(caSki), false),
  );

  const tbs = derSequence(
    derExplicit(0, derInteger(2)), // v3
    derInteger(positiveRandomSerial()),
    ALG_SHA256_RSA,
    subject,
    derSequence(derUtcTime(notBefore), derUtcTime(notAfter)),
    subject,
    spkiDer,
    derExplicit(3, extensions),
  );

  const caDer = signTbsCertificate(tbs, privateKey);
  const caCertPem = derToPem(caDer, 'CERTIFICATE');
  const caKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  return {
    caSubjectCN: commonName,
    caKeyPem,
    caCertPem,
    caDer,
    caSki,
    caKeyObject: privateKey,
  };
}

/**
 * Generate an RSA-2048 X.509 v3 leaf certificate for `hostname` signed by `caMaterial`.
 */
export function generateLeafCert(hostname, caMaterial) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });

  const now = Date.now();
  const notBefore = new Date(now - 24 * 60 * 60 * 1000);
  // Keep validity <= 30 days (< 398 days Chromium limit)
  const notAfter = new Date(now + 30 * 24 * 60 * 60 * 1000);
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const leafSki = computeSki(publicKey);

  // keyUsage: digitalSignature (bit 0 = 0x80) | keyEncipherment (bit 2 = 0x20) -> 0xA0, 5 unused bits
  const keyUsageBitString = derBitString(Buffer.from([0xa0]), 5);
  const basicConstraints = derSequence(); // CA:FALSE
  const extKeyUsage = derSequence(derOid(OID_SERVER_AUTH));
  const san = buildSanExtensionValue(hostname);
  const aki = derSequence(derTag(0x80, caMaterial.caSki));

  const extensions = derSequence(
    derExtension(OID_BASIC_CONSTRAINTS, basicConstraints, true),
    derExtension(OID_KEY_USAGE, keyUsageBitString, true),
    derExtension(OID_EXT_KEY_USAGE, extKeyUsage, false),
    derExtension(OID_SUBJECT_ALT_NAME, san, false),
    derExtension(OID_SUBJECT_KEY_ID, derOctetString(leafSki), false),
    derExtension(OID_AUTHORITY_KEY_ID, aki, false),
  );

  const tbs = derSequence(
    derExplicit(0, derInteger(2)),
    derInteger(positiveRandomSerial()),
    ALG_SHA256_RSA,
    derName(caMaterial.caSubjectCN),
    derSequence(derUtcTime(notBefore), derUtcTime(notAfter)),
    derName(hostname),
    spkiDer,
    derExplicit(3, extensions),
  );

  const der = signTbsCertificate(tbs, caMaterial.caKeyObject);
  const certPem = derToPem(der, 'CERTIFICATE');
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  return { keyPem, certPem, der };
}

/**
 * Manage local Root CA persistence/installation in Windows CurrentUser\Root
 * and dynamic per-host TLS SecureContexts.
 */
export class CertificateManager {
  constructor(dataDir, options = {}) {
    this.dataDir = dataDir;
    this.commonName = options.commonName || DEFAULT_CA_COMMON_NAME;
    this.tempCaPath = path.join(dataDir, 'temporary-ca.cer');
    this.persistentCaPath = path.join(dataDir, 'local-ca.cer');
    this.persistentKeyPath = path.join(dataDir, 'local-ca.key.pem');
    this.caMaterial = null;
    this.hostContexts = new Map();
    this.activePersistent = false;
    this.installedInSession = false;
  }

  getCaPem() {
    return this.caMaterial?.caCertPem || null;
  }

  async loadOrCreateCaMaterial() {
    await fs.mkdir(this.dataDir, { recursive: true });
    if (existsSync(this.persistentCaPath) && existsSync(this.persistentKeyPath)) {
      try {
        const caCertPem = await fs.readFile(this.persistentCaPath, 'utf8');
        const caKeyPem = await fs.readFile(this.persistentKeyPath, 'utf8');
        const x509 = new crypto.X509Certificate(caCertPem);
        const validTo = Date.parse(x509.validTo);
        if (
          Number.isFinite(validTo) &&
          validTo - Date.now() > 7 * 24 * 60 * 60 * 1000 &&
          x509.subject.includes(`CN=${this.commonName}`) &&
          x509.verify(x509.publicKey)
        ) {
          const caKeyObject = crypto.createPrivateKey(caKeyPem);
          const caSki = computeSki(x509.publicKey);
          return {
            material: {
              caSubjectCN: this.commonName,
              caKeyPem,
              caCertPem,
              caDer: x509.raw,
              caSki,
              caKeyObject,
            },
            reused: true,
          };
        }
      } catch {
        // Fall through to regenerate.
      }
    }

    const material = generateCaMaterial(this.commonName);
    await fs.writeFile(this.persistentCaPath, material.caCertPem, 'utf8');
    await fs.writeFile(this.persistentKeyPath, material.caKeyPem, 'utf8');
    return { material, reused: false };
  }

  async prepare({ persistentCa = false } = {}) {
    this.hostContexts.clear();
    const { material, reused } = await this.loadOrCreateCaMaterial();
    if (!reused) {
      await this.#removeTrustedFromStore();
    }

    this.caMaterial = material;
    this.activePersistent = Boolean(persistentCa);

    if (persistentCa) {
      await this.#ensureInstalled(this.persistentCaPath);
      this.installedInSession = true;
    } else {
      await fs.writeFile(this.tempCaPath, material.caDer);
      try {
        await this.#ensureInstalled(this.tempCaPath);
        this.installedInSession = true;
      } catch (error) {
        await fs.unlink(this.tempCaPath).catch(() => {});
        this.caMaterial = null;
        throw error;
      }
    }
    return material;
  }

  /**
   * Prepare an in-memory CA without touching Windows certificate store (used in tests).
   */
  prepareInMemory() {
    this.hostContexts.clear();
    this.caMaterial = generateCaMaterial(this.commonName);
    return this.caMaterial;
  }

  getHostContext(hostname) {
    if (!this.caMaterial) {
      throw new Error('CA 证书尚未准备就绪');
    }
    const normalized = String(hostname || '').toLowerCase();
    const cached = this.hostContexts.get(normalized);
    if (cached) {
      // Refresh insertion order for LRU behavior.
      this.hostContexts.delete(normalized);
      this.hostContexts.set(normalized, cached);
      return cached;
    }

    const leaf = generateLeafCert(normalized, this.caMaterial);
    const context = tls.createSecureContext({
      key: leaf.keyPem,
      cert: `${leaf.certPem}\n${this.caMaterial.caCertPem}`,
    });
    if (this.hostContexts.size >= MAX_HOST_CACHE) {
      const oldestKey = this.hostContexts.keys().next().value;
      this.hostContexts.delete(oldestKey);
    }
    this.hostContexts.set(normalized, context);
    return context;
  }

  async cleanup({ removePersistent = false } = {}) {
    this.hostContexts.clear();
    this.caMaterial = null;

    const shouldRemoveFromStore =
      removePersistent || (!this.activePersistent && (this.installedInSession || existsSync(this.tempCaPath)));
    if (shouldRemoveFromStore) {
      await this.#removeTrustedFromStore();
      this.installedInSession = false;
    }
    if (existsSync(this.tempCaPath)) {
      await fs.unlink(this.tempCaPath);
    }
    if (removePersistent) {
      if (existsSync(this.persistentCaPath)) {
        await fs.unlink(this.persistentCaPath);
      }
      if (existsSync(this.persistentKeyPath)) {
        await fs.unlink(this.persistentKeyPath);
      }
      this.activePersistent = false;
    }
  }

  async recoverStale() {
    if (existsSync(this.tempCaPath)) {
      await this.cleanup({ removePersistent: false });
      return true;
    }
    return false;
  }

  async #ensureInstalled(certPath) {
    const p = utf8Base64(certPath);
    const subject = utf8Base64(`CN=${this.commonName}`);
    await runPowerShell(`
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${p}'))
$subject = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${subject}'))
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($path)
$store = [Security.Cryptography.X509Certificates.X509Store]::new(
  [Security.Cryptography.X509Certificates.StoreName]::Root,
  [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
)
try {
  $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
  $exists = $store.Certificates | Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }
  $stale = @($store.Certificates |
    Where-Object {
      ($_.Subject -split ',' | ForEach-Object { $_.Trim() }) -contains $subject -and
      $_.Thumbprint -ne $certificate.Thumbprint
    } |
    ForEach-Object { $_.Thumbprint } |
    Sort-Object -Unique)
  $store.Close()

  if ($stale.Count -gt 0) {
    $registryPath = 'Software\\Microsoft\\SystemCertificates\\Root\\Certificates'
    $rootKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath, $true)
    try {
      if ($null -ne $rootKey) {
        foreach ($tp in $stale) {
          $rootKey.DeleteSubKeyTree($tp, $false)
        }
      }
    } finally {
      if ($null -ne $rootKey) { $rootKey.Dispose() }
    }
  }

  if (-not $exists) {
    $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    $store.Add($certificate)
  }
} finally {
  $store.Close()
  $certificate.Dispose()
}
`);
  }

  async #installTrusted(certPath) {
    const p = utf8Base64(certPath);
    await runPowerShell(`
$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${p}'))
$store = [Security.Cryptography.X509Certificates.X509Store]::new(
  [Security.Cryptography.X509Certificates.StoreName]::Root,
  [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
)
$certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($path)
try {
  $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  $store.Add($certificate)
} finally {
  $store.Close()
  $certificate.Dispose()
}
`);
  }

  async #removeTrustedFromStore() {
    // Match exact Subject CN and delete CurrentUser Root registry subkey silently (no Windows popup).
    const subject = utf8Base64(`CN=${this.commonName}`);
    await runPowerShell(`
$subject = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${subject}'))
function Get-HelperThumbprints {
  $store = [Security.Cryptography.X509Certificates.X509Store]::new(
    [Security.Cryptography.X509Certificates.StoreName]::Root,
    [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
  )
  try {
    $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
    @($store.Certificates |
      Where-Object {
        ($_.Subject -split ',' | ForEach-Object { $_.Trim() }) -contains $subject
      } |
      ForEach-Object { $_.Thumbprint } |
      Sort-Object -Unique)
  } finally {
    $store.Close()
  }
}
$thumbprints = @(Get-HelperThumbprints)
$registryPath = 'Software\\Microsoft\\SystemCertificates\\Root\\Certificates'
$rootKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath, $true)
try {
  if ($null -ne $rootKey) {
    foreach ($thumbprint in $thumbprints) {
      $rootKey.DeleteSubKeyTree($thumbprint, $false)
    }
  }
} finally {
  if ($null -ne $rootKey) { $rootKey.Dispose() }
}
$remaining = @(Get-HelperThumbprints)
if ($remaining.Count -gt 0) {
  throw "临时证书未能从当前用户受信任根存储移除: $($remaining -join ', ')"
}
`);
  }
}
