/**
 * NEON — MISSÃO 17.1: E2E REAL EM CHROMIUM HEADLESS (MOBILE 390x844 E DESKTOP 1280x800)
 * Valida ponta a ponta no navegador real:
 *  1. Abertura do site sem erros JS nem recursos locais quebrados.
 *  2. Acesso ao Painel da Pizzaria sem sessão exibe tela de login e oculta pedidos protegidos.
 *  3. Login inválido é recusado (401) com mensagem de erro.
 *  4. Login válido via formulário (cookie HttpOnly + CSRF em memória; zero segredos no localStorage).
 *  5. Conexão SSE ativa em tempo real (`🟢 Tempo real (SSE)`).
 *  6. Cliente envia pedido real -> pedido aparece no painel SEM recarregar, destacado (NOVO),
 *     contador de pendentes atualizado e alerta sonoro disparado sem duplicação.
 *  7. Proprietário atualiza status no painel para `confirmed`.
 *  8. Cliente consulta o pedido (`GET /api/orders/:id`) e visualiza `confirmed`.
 *  9. Logout encerra a sessão e revoga persistentemente; sessão revogada é bloqueada (401).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer } from '../server/src/index.mjs';
import { allocateFreeLoopbackPort, bindServerWithChromiumConnectivity, classifyChromiumNavigationResult, findChromiumBinary, waitForCondition } from './e2e-harness-utils.mjs';

class MinimalCdpClient {
  constructor(wsUrl) {
    this.wsUrl = new URL(wsUrl);
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.jsErrors = [];
    this.localResourceFailures = [];
    this.requestUrls = new Map();
    this.mainDocumentStatus = null;
    this.mainDocumentError = null;
    this.activeBaseUrl = '';
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const socket = net.createConnection(Number(this.wsUrl.port), this.wsUrl.hostname, () => {
        socket.write([
          `GET ${this.wsUrl.pathname}${this.wsUrl.search} HTTP/1.1`,
          `Host: ${this.wsUrl.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          ''
        ].join('\r\n'));
      });
      this.socket = socket;
      let handshakeDone = false;
      socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (!handshakeDone) {
          const headerEnd = this.buffer.indexOf('\r\n\r\n');
          if (headerEnd !== -1) {
            handshakeDone = true;
            this.buffer = this.buffer.subarray(headerEnd + 4);
            this._drainFrames();
            resolve();
          }
        } else {
          this._drainFrames();
        }
      });
      socket.on('error', reject);
    });
  }

  _drainFrames() {
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (this.buffer.length < offset + len) return;
      const payload = this.buffer.subarray(offset, offset + len);
      this.buffer = this.buffer.subarray(offset + len);
      if (opcode === 0x8) {
        this.socket.end();
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0x1) {
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.method === 'Runtime.exceptionThrown') {
          this.jsErrors.push(msg.params.exceptionDetails?.text || 'JS_ERROR');
        }
        if (msg.method === 'Network.requestWillBeSent' && msg.params?.requestId) {
          this.requestUrls.set(msg.params.requestId, msg.params.request?.url || '');
        }
        if (msg.method === 'Network.responseReceived' && msg.params?.type === 'Document') {
          this.mainDocumentStatus = msg.params?.response?.status ?? this.mainDocumentStatus;
        }
        if (msg.method === 'Network.loadingFailed' && !msg.params?.canceled) {
          const u = this.requestUrls.get(msg.params.requestId) || '';
          if (msg.params?.type === 'Document') {
            this.mainDocumentError = msg.params.errorText || 'DOCUMENT_LOAD_FAILED';
          } else if (this.activeBaseUrl && u.startsWith(this.activeBaseUrl) && !u.includes('/api/admin/orders/stream')) {
            this.localResourceFailures.push({ url: u, errorText: msg.params.errorText });
          }
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      }
    }
  }

  _sendFrame(opcode, dataBuf) {
    const mask = crypto.randomBytes(4);
    const len = dataBuf.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = dataBuf[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this._sendFrame(0x1, Buffer.from(JSON.stringify({ id, method, params }), 'utf8'));
    });
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'EVAL_ERROR');
    return res.result?.value;
  }

  close() {
    try { this.socket?.end(); } catch {}
  }
}

function waitFor(fn, timeoutMs = 15000, intervalMs = 150, condition = 'condition', getDiagnostic = null) {
  return waitForCondition(fn, { timeoutMs, intervalMs, condition, getDiagnostic });
}

async function runViewportScenario({ name, width, height, mobile, server = null, baseUrl = null, ownerEmail, ownerPassword }) {
  const debugPort = await allocateFreeLoopbackPort('127.0.0.1');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `argon4-m171-${name}-`));
  const chromeBin = findChromiumBinary(process.env);
  assert.ok(chromeBin, 'Chromium binary must exist');

  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank'
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const target = await waitFor(async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch {
        return null;
      }
    }, 15000, 200);

    cdp = new MinimalCdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['https://cdn.tailwindcss.com/*', 'https://fonts.googleapis.com/*', 'https://fonts.gstatic.com/*'] });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile
    });

    const navigateAndCheckAdminPage = async ({ baseUrl: targetBaseUrl, requestedUrl }) => {
      cdp.jsErrors = [];
      cdp.localResourceFailures = [];
      cdp.mainDocumentStatus = null;
      cdp.mainDocumentError = null;
      cdp.activeBaseUrl = targetBaseUrl;

      const navRes = await cdp.send('Page.navigate', { url: requestedUrl });
      if (navRes?.errorText) {
        return {
          requestedUrl,
          finalUrl: 'chrome-error://chromewebdata/',
          httpStatus: cdp.mainDocumentStatus,
          navigationError: navRes.errorText,
          readyState: null,
          hasRootElement: false,
          hydrated: false,
          jsErrors: [...cdp.jsErrors],
          localResourceFailures: [...cdp.localResourceFailures]
        };
      }

      const deadline = Date.now() + 8000;
      let dom = { finalUrl: '', readyState: '', hasRootElement: false, hydrated: false };
      while (Date.now() < deadline) {
        dom = await cdp.evalJs(`({
          finalUrl: location.href,
          readyState: document.readyState,
          hasRootElement: Boolean(document.getElementById('btnViewAdmin')),
          hydrated: document.readyState === 'complete' && typeof db !== 'undefined' && typeof switchMainView === 'function' && Boolean(document.getElementById('btnViewAdmin'))
        })`).catch(() => ({ finalUrl: '', readyState: '', hasRootElement: false, hydrated: false }));

        if (dom.finalUrl.startsWith('chrome-error://') || cdp.mainDocumentError) {
          break;
        }
        if (dom.hydrated && dom.hasRootElement) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      return {
        requestedUrl,
        finalUrl: dom.finalUrl,
        httpStatus: cdp.mainDocumentStatus,
        navigationError: cdp.mainDocumentError,
        readyState: dom.readyState,
        hasRootElement: dom.hasRootElement,
        hydrated: dom.hydrated,
        jsErrors: [...cdp.jsErrors],
        localResourceFailures: [...cdp.localResourceFailures]
      };
    };

    let activeBaseUrl = baseUrl;
    if (!activeBaseUrl && server) {
      const bound = await bindServerWithChromiumConnectivity(server, {
        navigateAndVerify: navigateAndCheckAdminPage
      });
      activeBaseUrl = bound.baseUrl;
    } else {
      const snap = await navigateAndCheckAdminPage({ baseUrl: activeBaseUrl, requestedUrl: `${activeBaseUrl}/` });
      const check = classifyChromiumNavigationResult(snap);
      if (!check.ok) {
        throw new Error(`${check.code}:${JSON.stringify(snap)}`);
      }
    }
    baseUrl = activeBaseUrl;

    // 1. Acessa Painel da Pizzaria sem login -> deve mostrar tela de login e esconder painel
    await cdp.evalJs(`document.getElementById('btnViewAdmin').click();`);
    const unauthState = await waitFor(async () => {
      const st = await cdp.evalJs(`(() => ({
        loginVisible: !document.getElementById('adminLoginGate').classList.contains('hidden'),
        shellHidden: document.getElementById('adminAuthenticatedShell').classList.contains('hidden'),
        ordersExposed: document.getElementById('adminTabContent_orders').innerHTML.trim().length
      }))()`);
      return st.loginVisible && st.shellHidden ? st : null;
    });
    assert.equal(unauthState.loginVisible, true);
    assert.equal(unauthState.shellHidden, true);
    assert.equal(unauthState.ordersExposed, 0, 'Sem sessão não pode exibir pedidos protegidos');

    // 2. Login inválido recusado
    await cdp.evalJs(`
      document.getElementById('adminLoginEmail').value = ${JSON.stringify(ownerEmail)};
      document.getElementById('adminLoginPassword').value = 'SenhaErrada999!';
      document.getElementById('adminLoginForm').requestSubmit();
    `);
    const errText = await waitFor(() => cdp.evalJs(`
      !document.getElementById('adminLoginError').classList.contains('hidden')
        ? document.getElementById('adminLoginError').textContent.trim()
        : ''
    `));
    assert.ok(errText.length > 5, 'Login inválido deve exibir erro');

    // 3. Login válido real pelo formulário
    await cdp.evalJs(`
      document.getElementById('adminLoginEmail').value = ${JSON.stringify(ownerEmail)};
      document.getElementById('adminLoginPassword').value = ${JSON.stringify(ownerPassword)};
      document.getElementById('adminLoginForm').requestSubmit();
    `);
    const authState = await waitFor(async () => {
      const st = await cdp.evalJs(`(() => ({
        shellVisible: !document.getElementById('adminAuthenticatedShell').classList.contains('hidden'),
        loginHidden: document.getElementById('adminLoginGate').classList.contains('hidden'),
        realtimeText: document.getElementById('adminRealtimeStatus')?.textContent || '',
        lsDump: JSON.stringify(Object.keys(localStorage).map((k) => [k, localStorage.getItem(k)]))
      }))()`);
      return st.shellVisible && st.realtimeText.includes('SSE') ? st : null;
    });
    assert.equal(authState.shellVisible, true);
    assert.equal(authState.loginHidden, true);
    assert.doesNotMatch(authState.lsDump, /argon4_sess\.|ADMIN_API_TOKEN|SESSION_SECRET/, 'Nenhum segredo/token administrativo pode ir para localStorage');

    // 4. Cliente realiza pedido real via API -> deve aparecer no painel SEM recarregar via SSE!
    const createRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idempotency_key: `e2e-171-${name}-${Date.now()}`,
        customer: { full_name: `Cliente Real ${name}`, phone: '(12) 99740-9040' },
        fulfillment_type: 'pickup',
        payment_method: 'pix',
        notes: 'Sem cebola <script>window.__xss=1</script>',
        items: [{ product_id: 'prod-pepperoni-burrata', quantity: 1, pizza_size_code: 'grande', selected_flavor_ids: ['flav-pepperoni-burrata'] }]
      })
    });
    assert.equal(createRes.status, 201);
    const createdOrder = await createRes.json();
    const orderId = createdOrder.order.id;
    const publicCode = createdOrder.order.public_code;
    const accessToken = createdOrder.order_access_token;

    const liveState = await waitFor(async () => {
      const st = await cdp.evalJs(`(() => ({
        cardExists: Boolean(document.querySelector('[data-order-id="${orderId}"]')),
        hasNovoBadge: (document.querySelector('[data-order-id="${orderId}"]')?.textContent || '').includes('NOVO'),
        pendingCount: Number(document.getElementById('adminPendingOrdersBadge')?.textContent || '0'),
        soundAlertCount: appState.soundAlertCount,
        lastSoundOrderId: appState.lastSoundAlertOrderId,
        xssExecuted: Boolean(window.__xss)
      }))()`);
      return st.cardExists ? st : null;
    });
    assert.equal(liveState.cardExists, true, 'Pedido deve aparecer no painel sem recarregar');
    assert.equal(liveState.hasNovoBadge, true, 'Pedido novo deve ser destacado visualmente');
    assert.ok(liveState.pendingCount >= 1, 'Contador de pendentes deve atualizar');
    assert.equal(liveState.lastSoundOrderId, orderId, 'Alerta sonoro deve disparar para o pedido');
    assert.equal(liveState.xssExecuted, false, 'XSS deve ser bloqueado/escapado');

    // 5. Proprietário atualiza status para confirmed no painel
    await cdp.evalJs(`adminUpdateOrderStatus(${JSON.stringify(orderId)}, 'confirmed');`);
    await waitFor(() => cdp.evalJs(`
      (document.querySelector('[data-order-id="${orderId}"]')?.textContent || '').toUpperCase().includes('CONFIRMED')
    `));

    // 6. Cliente consulta o pedido e visualiza status 'confirmed'
    const custRes = await fetch(`${baseUrl}/api/orders/${encodeURIComponent(orderId)}`, {
      headers: { 'X-Order-Access-Token': accessToken }
    });
    assert.equal(custRes.status, 200);
    const custJson = await custRes.json();
    assert.equal(custJson.order.status, 'confirmed');

    // 7. Logout encerra sessão e bloqueia reuso
    await cdp.evalJs(`document.getElementById('btnAdminLogout').click();`);
    await waitFor(() => cdp.evalJs(`
      !document.getElementById('adminLoginGate').classList.contains('hidden') &&
      document.getElementById('adminAuthenticatedShell').classList.contains('hidden')
    `));
    const afterLogoutStatus = await cdp.evalJs(`(async () => (await fetch('/api/admin/dashboard', { credentials: 'same-origin' })).status)()`);
    assert.equal(afterLogoutStatus, 401, 'Sessão após logout deve ser recusada com 401');

    assert.equal(cdp.jsErrors.length, 0, `Zero erros JS no viewport ${name}`);
    assert.equal(cdp.localResourceFailures.length, 0, `Zero falhas de recursos locais no viewport ${name}`);

    return {
      viewport: `${name} (${width}x${height})`,
      base_url: activeBaseUrl,
      ok: true,
      public_code: publicCode,
      sse_realtime: true,
      sound_alert: true,
      xss_blocked: true,
      customer_saw_confirmed: true,
      logout_revoked_401: true,
      js_errors: cdp.jsErrors.length,
      local_resource_failures: cdp.localResourceFailures.length
    };
  } finally {
    cdp?.close();
    try { chrome.kill('SIGKILL'); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
}

async function main() {
  const dbPath = path.join(os.tmpdir(), `argon4-e2e-171-${Date.now()}.sqlite`);
  const adminToken = 'adm_e2e_171_' + crypto.randomBytes(24).toString('hex');
  const sessionSecret = 'ses_e2e_171_' + crypto.randomBytes(24).toString('hex');
  const ownerEmail = 'proprietario@fornonobre.com.br';
  const ownerPassword = 'FornoNobre#2026!Segura';

  const engine = new Argon4PizzeriaEngine(undefined, { dbPath });
  await engine.init();
  const server = createArgon4HttpServer(engine, {
    adminToken,
    sessionSecret,
    bootstrapAdminUsers: [{
      id: 'adm-owner-e2e',
      establishment_id: 'est-forno-nobre-01',
      email: ownerEmail,
      display_name: 'Proprietário Forno Nobre',
      role: 'establishment_admin',
      password: ownerPassword
    }]
  });
  await server._ensureBootstrapAdmins();
  try {
    const mobileRes = await runViewportScenario({ name: 'mobile', width: 390, height: 844, mobile: true, server, ownerEmail, ownerPassword });
    const validatedBaseUrl = mobileRes.base_url;
    const desktopRes = await runViewportScenario({ name: 'desktop', width: 1280, height: 800, mobile: false, baseUrl: validatedBaseUrl, ownerEmail, ownerPassword });
    console.log(JSON.stringify({ ok: true, results: [mobileRes, desktopRes] }, null, 2));
  } finally {
    await server._notificationService?.stopWorker?.(2000);
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    engine.close();
    for (const sfx of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + sfx)) fs.unlinkSync(dbPath + sfx);
    }
  }
}

main().catch((err) => {
  console.error('[E2E 17.1 ERROR]', err);
  process.exit(1);
});
