/**
 * ARGON 4 — NEON MISSÃO 25.1 (AUD-25-06): WEB PUSH REAL COM VAPID (ES256 JWT),
 * CRIPTOGRAFIA RFC 8291 (aes128gcm) E PROTEÇÃO ANTI-SSRF / ANTI-DNS-REBINDING
 *
 * Implementação 100% nativa com `node:crypto`, `node:dns`, `node:https` e `node:net`:
 * - Bloqueia endpoints apontando para localhost, *.local, *.internal, IPs privados,
 *   loopback, link-local e metadados cloud (169.254.169.254, ::1, fc00::/7, fe80::/10).
 * - Resolve DNS antes da conexão e fixa o IP validado no socket TLS (`lookup` pinado),
 *   impedindo ataques de DNS rebinding entre validação e envio.
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';

/**
 * @typedef {Error & {code?: string, permanent?: boolean, transient?: boolean,
 *   httpStatus?: number, retryAfterMs?: number, subscriptionExpired?: boolean,
 *   errorCategory?: string}} PushError
 */

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const clean = String(str || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
  return Buffer.from(clean + pad, 'base64');
}

export function isPrivateOrReservedIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!ip) return true;

  // Desempacotar IPv4-mapped IPv6 (ex.: ::ffff:127.0.0.1 ou ::ffff:a9fe:a9fe)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) {
      ip = tail;
    } else if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(tail)) {
      const [hi, lo] = tail.split(':').map((x) => parseInt(x, 16));
      ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((n) => Number(n));
    const [a, b] = parts;
    if (a === 0) return true;                              // 0.0.0.0/8
    if (a === 10) return true;                             // 10.0.0.0/8 (RFC 1918)
    if (a === 100 && b >= 64 && b <= 127) return true;     // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true;                            // 127.0.0.0/8 (Loopback)
    if (a === 169 && b === 254) return true;               // 169.254.0.0/16 (Link-local / Cloud Metadata)
    if (a === 172 && b >= 16 && b <= 31) return true;      // 172.16.0.0/12 (RFC 1918)
    if (a === 192 && b === 168) return true;               // 192.168.0.0/16 (RFC 1918)
    if (a === 192 && b === 0 && parts[2] === 2) return true;
    if (a >= 224) return true;                             // Multicast / Reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    const clean = ip.split('%')[0];
    if (clean === '::' || clean === '::1') return true;
    if (/^(?:0+:){7}0*[01]$/.test(clean)) return true;
    // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
    const firstHextet = parseInt(clean.split(':')[0] || '0', 16);
    if (!Number.isNaN(firstHextet)) {
      if ((firstHextet & 0xfe00) === 0xfc00) return true;  // fc00::/7
      if ((firstHextet & 0xffc0) === 0xfe80) return true;  // fe80::/10
      if ((firstHextet & 0xff00) === 0xff00) return true;  // ff00::/8
    }
    return false;
  }

  return false;
}

export function isForbiddenPushHostname(rawHostname) {
  let host = String(rawHostname || '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  if (!host) return true;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return true;
  }

  if (net.isIP(host)) {
    return isPrivateOrReservedIp(host);
  }
  return false;
}

/**
 * Resolve DNS e garante que TODOS os IPs retornados sejam públicos (anti-SSRF / anti-DNS-rebinding).
 */
export async function resolveSafePushEndpointIp(endpointUrl, { allowLocalHttp = false, dnsLookupImpl = null } = {}) {
  const parsed = new URL(endpointUrl);
  let hostname = parsed.hostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  hostname = hostname.replace(/\.+$/, '');

  if (allowLocalHttp && (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1')) {
    return { ok: true, hostname, address: hostname === '::1' ? '::1' : '127.0.0.1', family: hostname === '::1' ? 6 : 4 };
  }

  if (isForbiddenPushHostname(hostname)) {
    /** @type {PushError} */
    const err = new Error('PUSH_ENDPOINT_SSRF_BLOCKED');
    err.permanent = true;
    err.transient = false;
    err.errorCategory = 'ssrf_blocked';
    throw err;
  }

  if (net.isIP(hostname)) {
    return { ok: true, hostname, address: hostname, family: net.isIPv6(hostname) ? 6 : 4 };
  }

  const lookupFn = dnsLookupImpl || ((h, opts) => dns.promises.lookup(h, opts));
  const records = await lookupFn(hostname, { all: true, verbatim: true });
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    /** @type {PushError} */
    const err = new Error('ENOTFOUND');
    err.code = 'ENOTFOUND';
    err.transient = true;
    err.errorCategory = 'dns_error';
    throw err;
  }

  for (const rec of list) {
    if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
      /** @type {PushError} */
      const err = new Error(`PUSH_ENDPOINT_SSRF_DNS_BLOCKED:${rec?.address || 'unknown'}`);
      err.permanent = true;
      err.transient = false;
      err.errorCategory = 'ssrf_blocked';
      throw err;
    }
  }

  return {
    ok: true,
    hostname,
    address: list[0].address,
    family: list[0].family || (net.isIPv6(list[0].address) ? 6 : 4)
  };
}

/**
 * Gera um par de chaves VAPID P-256 (publicKey 65 bytes uncompressed + privateKey 32 bytes) em base64url.
 */
export function generateVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: toBase64Url(ecdh.getPublicKey()),
    privateKey: toBase64Url(ecdh.getPrivateKey())
  };
}

/**
 * Valida rigorosamente uma inscrição Web Push (endpoint seguro anti-SSRF + chaves P-256 e auth).
 */
export function validatePushSubscription(sub, { allowLocalHttp = false } = {}) {
  if (!sub || typeof sub !== 'object') {
    return { ok: false, error: 'INVALID_PUSH_SUBSCRIPTION_PAYLOAD' };
  }
  const endpointRaw = String(sub.endpoint || '').trim();
  if (!endpointRaw || endpointRaw.length > 2048) {
    return { ok: false, error: 'INVALID_PUSH_ENDPOINT' };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(endpointRaw);
  } catch {
    return { ok: false, error: 'INVALID_PUSH_ENDPOINT' };
  }
  const isHttps = parsedUrl.protocol === 'https:';
  const isLocalHttp = allowLocalHttp && parsedUrl.protocol === 'http:' && (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
  if (!isHttps && !isLocalHttp) {
    return { ok: false, error: 'INVALID_PUSH_ENDPOINT_PROTOCOL' };
  }
  if (!isLocalHttp && isForbiddenPushHostname(parsedUrl.hostname)) {
    return { ok: false, error: 'PUSH_ENDPOINT_SSRF_BLOCKED' };
  }
  const p256dh = String(sub.keys?.p256dh ?? sub.p256dh ?? '').trim();
  const auth = String(sub.keys?.auth ?? sub.auth ?? '').trim();
  if (!p256dh || !auth) {
    return { ok: false, error: 'INVALID_PUSH_KEYS' };
  }
  let pubBuf;
  let authBuf;
  try {
    pubBuf = fromBase64Url(p256dh);
    authBuf = fromBase64Url(auth);
  } catch {
    return { ok: false, error: 'INVALID_PUSH_KEYS' };
  }
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    return { ok: false, error: 'INVALID_PUSH_P256DH_KEY' };
  }
  if (authBuf.length !== 16) {
    return { ok: false, error: 'INVALID_PUSH_AUTH_KEY' };
  }
  return {
    ok: true,
    subscription: {
      endpoint: parsedUrl.toString(),
      keys: { p256dh, auth }
    }
  };
}

/**
 * Assina JWT VAPID ES256 (RFC 8292) para o audience (origin) do Push Service.
 */
export function buildVapidAuthorizationHeader({ endpoint, vapidPublicKey, vapidPrivateKey, vapidSubject, expirationSeconds = 12 * 3600 }) {
  const url = new URL(endpoint);
  const audience = url.origin;
  const pubRaw = fromBase64Url(vapidPublicKey);
  const privRaw = fromBase64Url(vapidPrivateKey);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04 || privRaw.length !== 32) {
    throw new Error('INVALID_VAPID_KEYS');
  }
  const x = toBase64Url(pubRaw.subarray(1, 33));
  const y = toBase64Url(pubRaw.subarray(33, 65));
  const d = toBase64Url(privRaw);

  const keyObject = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', x, y, d },
    format: 'jwk'
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = toBase64Url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payloadB64 = toBase64Url(JSON.stringify({
    aud: audience,
    exp: nowSec + Math.max(60, Math.min(24 * 3600, Number(expirationSeconds) || 43200)),
    sub: String(vapidSubject || 'mailto:admin@fornonobre.com.br')
  }));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), { key: keyObject, dsaEncoding: 'ieee-p1363' });
  const jwt = `${signingInput}.${toBase64Url(sig)}`;
  return `vapid t=${jwt}, k=${vapidPublicKey}`;
}

function hkdfExtractAndExpand(salt, ikm, info, length) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
}

/**
 * Criptografa payload Web Push conforme RFC 8291 (Content-Encoding: aes128gcm).
 */
export function encryptWebPushPayload(plaintext, clientPublicKeyB64Url, clientAuthB64Url) {
  const userPublicKey = fromBase64Url(clientPublicKeyB64Url);
  const authSecret = fromBase64Url(clientAuthB64Url);
  if (userPublicKey.length !== 65 || userPublicKey[0] !== 0x04) {
    throw new Error('INVALID_PUSH_P256DH_KEY');
  }
  if (authSecret.length !== 16) {
    throw new Error('INVALID_PUSH_AUTH_KEY');
  }

  const serverEcdh = crypto.createECDH('prime256v1');
  serverEcdh.generateKeys();
  const serverPublicKey = serverEcdh.getPublicKey();
  const ecdhSecret = serverEcdh.computeSecret(userPublicKey);

  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userPublicKey,
    serverPublicKey
  ]);
  const ikm = hkdfExtractAndExpand(authSecret, ecdhSecret, keyInfo, 32);
  const cek = hkdfExtractAndExpand(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExtractAndExpand(salt, ikm, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const paddedPlain = Buffer.concat([plainBuf, Buffer.from([0x02])]);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(paddedPlain), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rsBuf, Buffer.from([serverPublicKey.length]), serverPublicKey]);
  return Buffer.concat([header, ciphertext]);
}

function sendPinnedHttpsPost({ url, pinnedAddress, pinnedFamily, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(Buffer.byteLength(body))
        },
        servername: parsed.hostname,
        lookup: (_hostname, _opts, cb) => cb(null, pinnedAddress, pinnedFamily)
      },
      (res) => {
        res.resume();
        resolve({
          status: res.statusCode,
          headers: {
            get: (k) => {
              const val = res.headers?.[String(k || '').toLowerCase()];
              return Array.isArray(val) ? val[0] : (val ?? null);
            }
          }
        });
      }
    );

    const onAbort = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.write(body);
    req.end();
  });
}

/**
 * Envia uma notificação Web Push real para o endpoint do navegador com VAPID + RFC 8291 + proteção anti-SSRF/DNS-rebinding.
 */
export async function sendWebPushNotification({
  subscription,
  payload,
  vapidPublicKey,
  vapidPrivateKey,
  vapidSubject,
  ttlSeconds = 300,
  timeoutMs = 8000,
  fetchImpl = null,
  dnsLookupImpl = null,
  allowLocalHttp = false,
  signal: signalParam = null,
  externalSignal: externalSignalParam = null
}) {
  const externalSignal = signalParam || externalSignalParam || null;
  const valid = validatePushSubscription(subscription, { allowLocalHttp });
  if (!valid.ok) {
    /** @type {PushError} */
    const err = new Error(valid.error);
    err.permanent = true;
    err.transient = false;
    err.errorCategory = valid.error === 'PUSH_ENDPOINT_SSRF_BLOCKED' ? 'ssrf_blocked' : 'client_permanent';
    throw err;
  }

  // Resolução DNS obrigatória em produção (fetchImpl == null) ou quando dnsLookupImpl é fornecido
  let resolved = null;
  if (!fetchImpl || dnsLookupImpl) {
    resolved = await resolveSafePushEndpointIp(subscription.endpoint, {
      allowLocalHttp,
      dnsLookupImpl
    });
  }

  const bodyStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const encryptedBody = encryptWebPushPayload(bodyStr, valid.subscription.keys.p256dh, valid.subscription.keys.auth);
  const authHeader = buildVapidAuthorizationHeader({
    endpoint: subscription.endpoint,
    vapidPublicKey,
    vapidPrivateKey,
    vapidSubject
  });

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new Error('PUSH_LEASE_LOST');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const parseRetryAfterMs = (headers) => {
    if (!headers) return null;
    const raw = typeof headers.get === 'function'
      ? headers.get('retry-after')
      : (headers['retry-after'] ?? headers['Retry-After'] ?? null);
    if (raw === null || raw === undefined || String(raw).trim() === '') return null;
    const str = String(raw).trim();
    if (/^\d+$/.test(str)) return Number(str) * 1000;
    const dt = Date.parse(str);
    if (!Number.isNaN(dt)) return Math.max(0, dt - Date.now());
    return null;
  };

  const reqHeaders = {
    Authorization: authHeader,
    TTL: String(ttlSeconds),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    Urgency: 'high'
  };

  const timer = setTimeout(() => controller.abort(), Math.max(50, Number(timeoutMs) || 8000));
  try {
    const parsedEndpoint = new URL(subscription.endpoint);
    let res;
    if (fetchImpl) {
      res = await fetchImpl(subscription.endpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: encryptedBody,
        signal: controller.signal
      });
    } else if (parsedEndpoint.protocol === 'https:') {
      // Conexão TLS com IP pinado (impede DNS rebinding entre a validação e o connect)
      res = await sendPinnedHttpsPost({
        url: subscription.endpoint,
        pinnedAddress: resolved.address,
        pinnedFamily: resolved.family,
        headers: reqHeaders,
        body: encryptedBody,
        signal: controller.signal
      });
    } else {
      res = await fetch(subscription.endpoint, {
        method: 'POST',
        headers: reqHeaders,
        body: encryptedBody,
        signal: controller.signal
      });
    }

    if (!res || typeof res.status !== 'number' || !Number.isInteger(res.status)) {
      /** @type {PushError} */
      const invErr = new Error('PUSH_INVALID_PROVIDER_RESPONSE');
      invErr.transient = true;
      invErr.errorCategory = 'invalid_response';
      throw invErr;
    }
    if (res.status === 200 || res.status === 201 || res.status === 202) {
      return { ok: true, status: res.status };
    }
    if (res.status === 404 || res.status === 410) {
      /** @type {PushError} */
      const err = new Error(`PUSH_SUBSCRIPTION_GONE_HTTP_${res.status}`);
      err.subscriptionExpired = true;
      err.permanent = true;
      err.transient = false;
      err.httpStatus = res.status;
      err.errorCategory = 'expired_subscription';
      throw err;
    }
    /** @type {PushError} */
    const err = new Error(`PUSH_HTTP_ERROR_${res.status}`);
    err.httpStatus = res.status;
    if (res.status === 429) {
      err.transient = true;
      err.errorCategory = 'rate_limited';
      err.retryAfterMs = parseRetryAfterMs(res.headers);
    } else if (res.status >= 500) {
      err.transient = true;
      err.errorCategory = 'server_error';
      err.retryAfterMs = parseRetryAfterMs(res.headers);
    } else {
      err.transient = false;
      err.permanent = true;
      err.errorCategory = 'client_permanent';
    }
    throw err;
  } catch (err) {
    if (externalSignal?.aborted) {
      throw new Error('PUSH_LEASE_LOST');
    }
    if (err?.name === 'AbortError') {
      /** @type {PushError} */
      const tErr = new Error('PUSH_HTTP_TIMEOUT');
      tErr.transient = true;
      tErr.errorCategory = 'timeout';
      throw tErr;
    }
    const sysCode = String(err?.code || err?.cause?.code || '').toUpperCase();
    const msgUpper = String(err?.message || '').toUpperCase();
    if (!err?.errorCategory) {
      if (['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'].includes(sysCode) || msgUpper.includes('ENOTFOUND') || msgUpper.includes('EAI_AGAIN')) {
        err.transient = true;
        err.errorCategory = 'dns_error';
      } else if (
        ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(sysCode) ||
        msgUpper.includes('ECONNREFUSED') || msgUpper.includes('ECONNRESET') || msgUpper.includes('FETCH FAILED')
      ) {
        err.transient = true;
        err.errorCategory = 'connection_error';
      } else if (err?.transient === undefined && !err?.subscriptionExpired && !err?.permanent) {
        err.transient = true;
        err.errorCategory = 'network_error';
      }
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}
