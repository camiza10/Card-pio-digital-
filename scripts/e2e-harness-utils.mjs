/**
 * ARGON 4 — NEON MISSÃO 25.3.1 (R4): UTILITÁRIOS COMPARTILHADOS DE HARNESS E2E CHROMIUM
 *
 * Centraliza:
 *  - Verificação A (Servidor): bind + probe HTTP real em `/api/health` com `X-Correlation-Id` único.
 *  - Verificação B (Chromium real): navegação real do Chromium até `${baseUrl}/`, diferenciando
 *    rigorosamente falha de conectividade (elegível para fallback de endereço) de falha HTTP (>= 400)
 *    ou falha de aplicação (erros JS, recursos locais quebrados, falha de hidratação — que abortam
 *    imediatamente sem mascarar defeitos com fallback).
 *  - Liberação garantida de servidor e porta em cada tentativa malsucedida.
 *  - Erro explícito `CHROMIUM_CONNECTIVITY_FAILED` com diagnóstico completo quando todos os candidatos falham.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

export function findChromiumBinary(env = process.env) {
  const candidates = [
    env?.CHROME_BIN,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export function allocateFreeLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, host, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export async function closeServerSafely(server) {
  if (!server || !server.listening) return;
  try { server.closeAllConnections?.(); } catch {}
  await new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Verificação A — Testa conectividade HTTP real contra a instância Argon 4 em `/api/health`,
 * exigindo HTTP 200, JSON `{ ok: true, status: 'healthy', driver }` e eco exato de `X-Correlation-Id`.
 */
export async function probeArgon4Health(baseUrl, { timeoutMs = 2500, fetchImpl = globalThis.fetch } = {}) {
  const probeId = `e2e-probe-${crypto.randomBytes(8).toString('hex')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}/api/health`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Correlation-Id': probeId
      },
      signal: controller.signal
    });
    const echoedId = res.headers?.get?.('x-correlation-id') || null;
    if (res.status !== 200) {
      throw new Error(`HEALTH_HTTP_${res.status}`);
    }
    if (echoedId !== probeId) {
      throw new Error(`HEALTH_CORRELATION_MISMATCH:expected=${probeId},actual=${echoedId}`);
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      throw new Error('HEALTH_INVALID_JSON');
    }
    if (!body || body.ok !== true || body.status !== 'healthy' || typeof body.driver !== 'string') {
      throw new Error(`HEALTH_UNEXPECTED_PAYLOAD:${JSON.stringify(body)}`);
    }
    return { ok: true, status: res.status, driver: body.driver, probeId };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`HEALTH_TIMEOUT_${timeoutMs}MS`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Classifica rigorosamente o resultado da navegação real no Chromium:
 *  - `connectivity` (retryableAddress=true): chrome-error://, about:blank, erro de conexão/navegação ou ausência de resposta HTTP do documento.
 *  - `http_error` (retryableAddress=false): documento principal retornou HTTP >= 400 (não mascara com fallback).
 *  - `application_error` (retryableAddress=false): página carregou HTTP 2xx, mas falhou hidratação, elemento raiz ausente, jsErrors ou recursos locais quebrados.
 */
export function classifyChromiumNavigationResult({
  requestedUrl = '',
  finalUrl = '',
  httpStatus = null,
  navigationError = null,
  readyState = null,
  hasRootElement = false,
  hydrated = false,
  jsErrors = [],
  localResourceFailures = []
} = {}) {
  const cleanFinal = String(finalUrl || '').trim();
  const navErrStr = navigationError ? String(navigationError) : null;
  const isChromeError = !cleanFinal || cleanFinal.startsWith('chrome-error://') || cleanFinal === 'about:blank';

  // 1. Falha de conectividade do Chromium (elegível para fallback de endereço)
  if (isChromeError || (navErrStr && (httpStatus === null || httpStatus === undefined))) {
    return {
      ok: false,
      category: 'connectivity',
      retryableAddress: true,
      code: 'BROWSER_NAVIGATION_FAILED',
      reason: navErrStr || `Chromium landed on ${cleanFinal || '<empty>'} instead of ${requestedUrl}`
    };
  }

  // 2. Falha HTTP do servidor (não mascara com fallback)
  if (httpStatus !== null && httpStatus !== undefined && (Number(httpStatus) < 200 || Number(httpStatus) >= 400)) {
    return {
      ok: false,
      category: 'http_error',
      retryableAddress: false,
      code: 'BROWSER_HTTP_ERROR',
      reason: `Main document returned HTTP ${httpStatus}`
    };
  }

  // 3. Falha da aplicação (página carregou, mas aplicação quebrou — não faz fallback de endereço)
  if (Array.isArray(jsErrors) && jsErrors.length > 0) {
    return {
      ok: false,
      category: 'application_error',
      retryableAddress: false,
      code: 'BROWSER_JS_ERRORS_DETECTED',
      reason: `JavaScript errors during initial load: ${jsErrors.join('; ')}`
    };
  }

  if (Array.isArray(localResourceFailures) && localResourceFailures.length > 0) {
    return {
      ok: false,
      category: 'application_error',
      retryableAddress: false,
      code: 'BROWSER_LOCAL_RESOURCE_FAILED',
      reason: `Local resource failures during initial load: ${localResourceFailures.length}`
    };
  }

  if (!hasRootElement || !hydrated) {
    return {
      ok: false,
      category: 'application_error',
      retryableAddress: false,
      code: 'BROWSER_HYDRATION_FAILED',
      reason: `Application failed to hydrate (readyState=${readyState}, hasRootElement=${Boolean(hasRootElement)}, hydrated=${Boolean(hydrated)})`
    };
  }

  return { ok: true, category: 'ok', retryableAddress: false, code: null, reason: null };
}

export async function bindLoopbackServer(
  server,
  {
    candidates = null,
    preferredHost = process.env.E2E_BIND_HOST || '127.0.0.2',
    fallbackHost = '127.0.0.1',
    probePath = '/api/health',
    probeTimeoutMs = 2500,
    validateConnectivity = null
  } = {}
) {
  const rawList = Array.isArray(candidates) && candidates.length > 0
    ? candidates
    : [preferredHost, fallbackHost, '127.0.0.2', '127.0.0.1', 'localhost'];
  const uniqueCandidates = [...new Set(rawList.map((h) => String(h || '').trim()).filter(Boolean))];
  const attempts = [];

  const validator = typeof validateConnectivity === 'function'
    ? validateConnectivity
    : (baseUrl) => probeArgon4Health(baseUrl, { timeoutMs: probeTimeoutMs });

  for (const candidateHost of uniqueCandidates) {
    let bindError = null;
    let boundPort = null;
    let boundAddress = candidateHost;

    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => {
          server.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.off('error', onErr);
          resolve();
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(0, candidateHost);
      });
      const addr = server.address();
      boundPort = addr.port;
      boundAddress = candidateHost === 'localhost' ? 'localhost' : addr.address;
    } catch (err) {
      bindError = err?.code || err?.message || String(err);
      await closeServerSafely(server);
      attempts.push({ host: candidateHost, stage: 'bind', error: bindError });
      continue;
    }

    const baseUrl = `http://${boundAddress}:${boundPort}`;
    try {
      const probeResult = await validator(baseUrl, { host: boundAddress, port: boundPort, probePath });
      return {
        host: boundAddress,
        port: boundPort,
        baseUrl,
        probe: probeResult,
        attempts
      };
    } catch (connErr) {
      const connErrorMsg = connErr?.message || String(connErr);
      await closeServerSafely(server);
      attempts.push({
        host: candidateHost,
        boundAddress,
        port: boundPort,
        stage: 'connectivity',
        error: connErrorMsg
      });
    }
  }

  throw new Error(`LOOPBACK_CONNECTIVITY_FAILED:${JSON.stringify({ candidates: uniqueCandidates, attempts })}`);
}

/**
 * Seleciona e valida o endereço de loopback exigindo TANTO Verificação A (servidor + /api/health via Node.js)
 * QUANTO Verificação B (navegação real e hidratação no Chromium).
 *
 * - Fallback ocorre EXCLUSIVAMENTE em falhas de bind ou conectividade (nunca em falha HTTP >= 400 ou defeito da aplicação).
 * - Fecha o servidor e libera a porta em cada tentativa malsucedida.
 * - Lança `CHROMIUM_CONNECTIVITY_FAILED` com diagnóstico completo se todos os candidatos falharem.
 */
export async function bindServerWithChromiumConnectivity(
  server,
  {
    candidates = null,
    preferredHost = process.env.E2E_BIND_HOST || '127.0.0.2',
    fallbackHost = '127.0.0.1',
    probeTimeoutMs = 2500,
    validateServerConnectivity = null,
    navigateAndVerify
  } = {}
) {
  if (typeof navigateAndVerify !== 'function') {
    throw new Error('CHROMIUM_NAVIGATE_VALIDATOR_REQUIRED: navigateAndVerify é obrigatório para validar conectividade real do Chromium.');
  }

  const rawList = Array.isArray(candidates) && candidates.length > 0
    ? candidates
    : [preferredHost, fallbackHost, '127.0.0.2', '127.0.0.1', 'localhost'];
  const uniqueCandidates = [...new Set(rawList.map((h) => String(h || '').trim()).filter(Boolean))];
  const attempts = [];
  const serverValidator = typeof validateServerConnectivity === 'function'
    ? validateServerConnectivity
    : (baseUrl) => probeArgon4Health(baseUrl, { timeoutMs: probeTimeoutMs });

  for (let idx = 0; idx < uniqueCandidates.length; idx += 1) {
    const candidateHost = uniqueCandidates[idx];
    const nextCandidate = uniqueCandidates[idx + 1] || null;
    const t0 = Date.now();
    let boundPort = null;
    let boundAddress = candidateHost;

    // Verificação A.1: Bind do servidor
    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => {
          server.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          server.off('error', onErr);
          resolve();
        };
        server.once('error', onErr);
        server.once('listening', onListen);
        server.listen(0, candidateHost);
      });
      const addr = server.address();
      boundPort = addr.port;
      boundAddress = candidateHost === 'localhost' ? 'localhost' : addr.address;
    } catch (bindErr) {
      await closeServerSafely(server);
      attempts.push({
        candidateHost,
        requestedUrl: null,
        finalUrl: null,
        httpStatus: null,
        navigationError: null,
        readyState: null,
        hasRootElement: false,
        hydrated: false,
        jsErrors: [],
        localResourceFailures: [],
        nodeProbeResult: { ok: false, stage: 'bind', error: bindErr?.code || bindErr?.message || String(bindErr) },
        elapsedMs: Date.now() - t0,
        nextCandidate,
        failureCategory: 'bind'
      });
      continue;
    }

    const baseUrl = `http://${boundAddress}:${boundPort}`;
    const requestedUrl = `${baseUrl}/`;

    // Verificação A.2: Probe HTTP real do servidor (/api/health + X-Correlation-Id)
    let nodeProbeResult;
    try {
      nodeProbeResult = await serverValidator(baseUrl, { host: boundAddress, port: boundPort });
    } catch (probeErr) {
      await closeServerSafely(server);
      attempts.push({
        candidateHost,
        requestedUrl,
        finalUrl: null,
        httpStatus: null,
        navigationError: null,
        readyState: null,
        hasRootElement: false,
        hydrated: false,
        jsErrors: [],
        localResourceFailures: [],
        nodeProbeResult: { ok: false, stage: 'http_probe', error: probeErr?.message || String(probeErr) },
        elapsedMs: Date.now() - t0,
        nextCandidate,
        failureCategory: 'server_probe'
      });
      continue;
    }

    // Verificação B: Navegação real e hidratação no Chromium
    let navSnapshot;
    try {
      navSnapshot = await navigateAndVerify({
        candidateHost,
        host: boundAddress,
        port: boundPort,
        baseUrl,
        requestedUrl,
        nodeProbeResult
      });
    } catch (navErr) {
      navSnapshot = {
        requestedUrl,
        finalUrl: null,
        httpStatus: null,
        navigationError: navErr?.message || String(navErr),
        readyState: null,
        hasRootElement: false,
        hydrated: false,
        jsErrors: [],
        localResourceFailures: []
      };
    }

    const classification = classifyChromiumNavigationResult({
      requestedUrl,
      finalUrl: navSnapshot?.finalUrl ?? navSnapshot?.href ?? '',
      httpStatus: navSnapshot?.httpStatus ?? null,
      navigationError: navSnapshot?.navigationError ?? null,
      readyState: navSnapshot?.readyState ?? null,
      hasRootElement: Boolean(navSnapshot?.hasRootElement),
      hydrated: Boolean(navSnapshot?.hydrated),
      jsErrors: navSnapshot?.jsErrors || [],
      localResourceFailures: navSnapshot?.localResourceFailures || []
    });

    if (classification.ok) {
      return {
        host: boundAddress,
        port: boundPort,
        baseUrl,
        requestedUrl,
        nodeProbeResult,
        chromiumCheck: { ...navSnapshot, ok: true },
        attempts
      };
    }

    const diagnosticEntry = {
      candidateHost,
      requestedUrl,
      finalUrl: navSnapshot?.finalUrl ?? navSnapshot?.href ?? null,
      httpStatus: navSnapshot?.httpStatus ?? null,
      navigationError: navSnapshot?.navigationError ?? classification.reason,
      readyState: navSnapshot?.readyState ?? null,
      hasRootElement: Boolean(navSnapshot?.hasRootElement),
      hydrated: Boolean(navSnapshot?.hydrated),
      jsErrors: navSnapshot?.jsErrors || [],
      localResourceFailures: navSnapshot?.localResourceFailures || [],
      nodeProbeResult,
      elapsedMs: Date.now() - t0,
      nextCandidate: classification.retryableAddress ? nextCandidate : null,
      failureCategory: classification.category
    };

    // Fechar servidor e liberar porta antes de prosseguir ou abortar
    await closeServerSafely(server);

    // Falha HTTP (>= 400) ou falha da aplicação: NÃO fazer fallback de endereço (não mascarar defeitos do produto)
    if (!classification.retryableAddress) {
      throw new Error(`${classification.code}:${JSON.stringify(diagnosticEntry)}`);
    }

    attempts.push(diagnosticEntry);
  }

  throw new Error(`CHROMIUM_CONNECTIVITY_FAILED:${JSON.stringify({ candidates: uniqueCandidates, attempts })}`);
}

export function assertNavigationHealthy({
  href = '',
  httpStatus = null,
  jsErrors = [],
  localResourceFailures = []
} = {}) {
  const cleanHref = String(href || '').trim();
  if (!cleanHref || cleanHref.startsWith('chrome-error://') || cleanHref === 'about:blank') {
    throw new Error(
      `BROWSER_NAVIGATION_FAILED:${JSON.stringify({ href: cleanHref, httpStatus, jsErrors, localResourceFailures })}`
    );
  }
  if (httpStatus !== null && httpStatus !== undefined && (Number(httpStatus) < 200 || Number(httpStatus) >= 400)) {
    throw new Error(
      `BROWSER_HTTP_ERROR:${JSON.stringify({ href: cleanHref, httpStatus, jsErrors, localResourceFailures })}`
    );
  }
  if (Array.isArray(jsErrors) && jsErrors.length > 0) {
    throw new Error(
      `BROWSER_JS_ERRORS_DETECTED:${JSON.stringify({ href: cleanHref, httpStatus, jsErrors })}`
    );
  }
  if (Array.isArray(localResourceFailures) && localResourceFailures.length > 0) {
    throw new Error(
      `BROWSER_LOCAL_RESOURCE_FAILED:${JSON.stringify({ href: cleanHref, httpStatus, localResourceFailures })}`
    );
  }
  return { ok: true, href: cleanHref, httpStatus };
}

export async function waitForCondition(
  fn,
  {
    timeoutMs = 15000,
    intervalMs = 150,
    condition = 'condition',
    getDiagnostic = null
  } = {}
) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  let diagnostic = {};
  if (typeof getDiagnostic === 'function') {
    try {
      diagnostic = (await getDiagnostic()) || {};
    } catch (diagErr) {
      diagnostic = { diagnosticError: diagErr?.message || String(diagErr) };
    }
  }
  const payload = {
    condition,
    elapsedMs: Date.now() - start,
    url: diagnostic.url ?? diagnostic.href ?? null,
    httpStatus: diagnostic.httpStatus ?? null,
    readyState: diagnostic.readyState ?? null,
    jsErrors: diagnostic.jsErrors ?? [],
    localResourceFailures: diagnostic.localResourceFailures ?? [],
    lastError
  };
  throw new Error(`TIMEOUT_WAITING_FOR_CONDITION:${condition}:${JSON.stringify(payload)}`);
}
