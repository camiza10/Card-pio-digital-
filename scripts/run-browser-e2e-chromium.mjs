/**
 * ARGON 4 — MISSÃO 08: TESTE REAL DE NAVEGADOR PONTA A PONTA (CHROMIUM HEADLESS + CDP)
 *
 * Executa o fluxo real em um navegador Chromium real (viewport mobile Android 390x844)
 * conectado ao servidor HTTP Node.js e ao banco SQLite ACID em disco:
 * 1. Abre http://127.0.0.1:<port>/ e aguarda hidratação real via GET /api/catalog
 * 2. Verifica ausência de erros JS e ausência de overflow horizontal no mobile (390px)
 * 3. Monta pizza meio a meio + borda no modal e adiciona ao carrinho
 * 4. Preenche checkout sem CEP e finaliza pedido real (POST /api/orders -> SQLite)
 * 5. Valida exibição do modal de confirmação com código #PZ-9041 e status persistido
 * 6. Carrega Painel Administrativo autenticado no navegador e atualiza status para 'confirmed'
 * 7. Consulta novamente o pedido pelo cliente (GET /api/orders/:id) e confirma status 'confirmed'
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Argon4PizzeriaEngine } from '../server/src/domain/argon4Engine.mjs';
import { createArgon4HttpServer, issueAdminSessionToken } from '../server/src/index.mjs';
import { allocateFreeLoopbackPort, bindServerWithChromiumConnectivity, findChromiumBinary } from './e2e-harness-utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
        const req = [
          `GET ${this.wsUrl.pathname}${this.wsUrl.search} HTTP/1.1`,
          `Host: ${this.wsUrl.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '',
          ''
        ].join('\r\n');
        socket.write(req);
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
        if (msg.method === "Runtime.exceptionThrown") { this.jsErrors.push(msg.params.exceptionDetails?.text || "JS_ERROR"); console.error("CDP EXCEPTION:", JSON.stringify(msg.params.exceptionDetails, null, 2)); }
        if (msg.method === "Network.requestWillBeSent" && msg.params?.requestId) { this.requestUrls.set(msg.params.requestId, msg.params.request?.url || ""); }
        if (msg.method === "Network.responseReceived" && msg.params?.type === "Document") { this.mainDocumentStatus = msg.params?.response?.status ?? this.mainDocumentStatus; }
        if (msg.method === "Network.loadingFailed" && !msg.params?.canceled) { const u = this.requestUrls.get(msg.params.requestId) || ""; if (msg.params?.type === "Document") { this.mainDocumentError = msg.params.errorText || "DOCUMENT_LOAD_FAILED"; } else if (this.activeBaseUrl && u.startsWith(this.activeBaseUrl)) { this.localResourceFailures.push({ url: u, errorText: msg.params.errorText }); } }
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
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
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
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res?.exceptionDetails) {
      throw new Error(`Browser JS Exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res?.result?.value;
  }

  close() {
    try { this.socket?.end(); } catch {}
  }
}

async function runBrowserE2E() {
  const tempDbPath = path.join(__dirname, `../data/test-browser-e2e-${process.pid}-${Date.now()}.sqlite`);
  const userDataDir = path.join(__dirname, `../data/chrome-profile-${process.pid}-${Date.now()}`);
  const adminSecret = 'm08_cdp_adm_' + crypto.randomBytes(16).toString('hex');
  const sessionSecret = 'm08_cdp_sess_' + crypto.randomBytes(16).toString('hex');
  const adminToken = issueAdminSessionToken({
    sub: 'browser-e2e-admin',
    role: 'establishment_admin',
    establishment_id: 'est-forno-nobre-01',
    secret: sessionSecret
  });

  const engine = new Argon4PizzeriaEngine(undefined, { dbPath: tempDbPath });
  await engine.init();
  const server = createArgon4HttpServer(engine, {
    adminToken: adminSecret,
    sessionSecret,
    maxRequestsPerMinute: 10000
  });
  const cdpPort = await allocateFreeLoopbackPort('127.0.0.1');
  const chromeBin = findChromiumBinary(process.env);
  assert.ok(chromeBin, 'Binário do Chromium/Chrome não encontrado (defina CHROME_BIN ou instale chromium)');
  const chrome = spawn(chromeBin, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank'
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    let targetWsUrl = null;
    for (let i = 0; i < 40; i++) {
      try {
        const listRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const pages = await listRes.json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) {
          targetWsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(targetWsUrl, 'Chromium headless CDP deve responder');

    cdp = new MinimalCdpClient(targetWsUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setBlockedURLs', { urls: ['https://cdn.tailwindcss.com/*', 'https://fonts.googleapis.com/*', 'https://fonts.gstatic.com/*'] });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
      screenWidth: 390,
      screenHeight: 844
    });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

    await bindServerWithChromiumConnectivity(server, {
      navigateAndVerify: async ({ baseUrl, requestedUrl }) => {
        cdp.jsErrors = [];
        cdp.localResourceFailures = [];
        cdp.mainDocumentStatus = null;
        cdp.mainDocumentError = null;
        cdp.activeBaseUrl = baseUrl;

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
            hasRootElement: Boolean(document.getElementById('storefrontView') || document.getElementById('btnViewAdmin')),
            hydrated: document.readyState === 'complete' && typeof db !== 'undefined' && typeof renderStorefront === 'function'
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
      }
    });
    await new Promise((r) => setTimeout(r, 300));

    // 1. Verificar carregamento real do cardápio e ausência de overflow horizontal no mobile (390px)
        const initialCheck = await cdp.evalJs(`(() => {
      return {
        title: document.title,
        categoriesCount: db.categories.filter(c => c.is_active).length,
        productsCount: db.products.filter(p => !p.is_deleted).length,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        devicePixelRatio: window.devicePixelRatio,
        maxTouchPoints: navigator.maxTouchPoints
      };
    })()`);
    assert.equal(initialCheck.categoriesCount, 5);
    assert.ok(initialCheck.productsCount >= 6);
    assert.equal(initialCheck.innerWidth, 390, `innerWidth real deve ser 390px, obtido ${initialCheck.innerWidth}`);
    assert.equal(initialCheck.innerHeight, 844, `innerHeight real deve ser 844px, obtido ${initialCheck.innerHeight}`);
    assert.equal(initialCheck.devicePixelRatio, 2);
    assert.ok(initialCheck.maxTouchPoints > 0, "hasTouch deve estar ativo na emulação mobile");
    assert.ok(initialCheck.scrollWidth <= 390, `Sem overflow horizontal no mobile 390px: ${initialCheck.scrollWidth} <= 390`);
    assert.equal(cdp.jsErrors.length, 0, "Zero erros JavaScript no carregamento");
    assert.equal(cdp.localResourceFailures.length, 0, "Zero falhas de carregamento de recursos locais");

    // 2. Abrir modal de personalização de pizza, montar meio a meio + borda Catupiry e adicionar ao carrinho
    const cartCheck = await cdp.evalJs(`(() => {
      openProductModal('prod-pepperoni-burrata');
      setDraftSplitCount(2);
      toggleDraftFlavor('flav-calabresa-artesanal');
      setDraftCrust('crust-catupiry');
      confirmCustomizerToCart();
      return {
        cartLen: appState.cart.length,
        itemName: appState.cart[0]?.product_name,
        flavorsLen: appState.cart[0]?.selected_flavor_ids?.length,
        crustId: appState.cart[0]?.selected_crust_id
      };
    })()`);
    assert.equal(cartCheck.cartLen, 1);
    assert.equal(cartCheck.flavorsLen, 2);
    assert.equal(cartCheck.crustId, 'crust-catupiry');

    // 3. Preencher checkout sem CEP e finalizar pedido real via POST /api/orders
    const orderResult = await cdp.evalJs(`(async () => {
      openCartCheckoutModal();
      appState.checkoutForm.full_name = 'Érick Almeida';
      appState.checkoutForm.phone = '(12) 99740-9040';
      appState.checkoutForm.fulfillment_type = 'delivery';
      appState.checkoutForm.neighborhood = 'Itaguá';
      appState.checkoutForm.street = 'Av. Leovigildo Dias Vieira';
      appState.checkoutForm.street_number = '810';
      appState.checkoutForm.payment_method = 'pix';
      await submitFinalOrder();
      return {
        modalHidden: document.getElementById('orderConfirmationModal').classList.contains('hidden'),
        modalText: document.getElementById('orderConfirmationContent').innerText,
        lastOrderAccess: appState.lastOrderAccess
      };
    })()`);
    assert.equal(orderResult.modalHidden, false, 'Modal de confirmação deve abrir após persistência real no backend');
    assert.ok(orderResult.lastOrderAccess?.order_id, 'order_id real deve ser retornado pelo backend');
    assert.ok(orderResult.modalText.includes(orderResult.lastOrderAccess.public_code), 'Código público do pedido deve aparecer no modal');
    assert.ok(orderResult.modalText.includes('PERSISTIDO NO BANCO DE DADOS'), 'Confirmação real de persistência deve ser exibida');

    // 4. Autenticar administrador na interface, carregar painel real do backend e atualizar status para 'confirmed'
    const adminUpdate = await cdp.evalJs(`(async () => {
      appState.adminBearerToken = ${JSON.stringify(adminToken)};
      await hydrateAdminDashboardFromBackend();
      const orderId = appState.lastOrderAccess.order_id;
      await adminUpdateOrderStatus(orderId, 'confirmed');
      await openOrderLookupModal();
      return {
        ordersInAdmin: db.orders.length,
        adminOrderStatus: db.orders.find(o => o.id === orderId)?.status,
        lookupText: document.getElementById('orderConfirmationContent').innerText
      };
    })()`);
    assert.equal(adminUpdate.ordersInAdmin, 1);
    assert.equal(adminUpdate.adminOrderStatus, 'confirmed');
    assert.ok(adminUpdate.lookupText.includes('Pedido Confirmado pela Pizzaria'), 'Consulta posterior do cliente deve refletir status atualizado no backend');

    console.log(JSON.stringify({
      ok: true,
      browser: 'Chromium Headless (390x844 Mobile)',
      public_code: orderResult.lastOrderAccess.public_code,
      final_status: adminUpdate.adminOrderStatus,
      viewport: {
        innerWidth: initialCheck.innerWidth,
        innerHeight: initialCheck.innerHeight,
        scrollWidth: initialCheck.scrollWidth,
        devicePixelRatio: initialCheck.devicePixelRatio,
        isMobile: true,
        hasTouch: initialCheck.maxTouchPoints > 0
      },
      js_errors: cdp.jsErrors.length,
      local_resource_failures: cdp.localResourceFailures.length
    }, null, 2));
  } finally {
    cdp?.close();
    chrome.kill('SIGKILL');
    await server._notificationService?.stopWorker?.(2000);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    engine?.close?.();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDbPath + suffix)) fs.unlinkSync(tempDbPath + suffix);
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

runBrowserE2E().catch((err) => {
  console.error('[BROWSER E2E FAILED]', err);
  process.exit(1);
});
