/**
 * ARGON 4 — NEON MISSÃO 17.1 / 17.2 / 19 / 20:
 * SERVIÇO PERSISTENTE DE NOTIFICAÇÕES DE PEDIDOS (SSE + WORKER WEB PUSH COM LEASE, FENCING TOKEN E RENOVAÇÃO)
 * - Transactional Outbox pós-commit (`onOrderCommitted`).
 * - Reivindicação atômica de lotes com identidade exclusiva (`claim_token`) e `fencing_token` monotônico.
 * - Renovação periódica de lease durante processamentos longos (`renewNotificationEventLease`), com interrupção
 *   imediata em caso de perda de propriedade (`leaseLost`).
 * - Atualizações de estado estritamente protegidas por fencing token (workers antigos são rejeitados no banco).
 * - Concorrência limitada por lote (`PUSH_WORKER_CONCURRENCY`, padrão 3) e shutdown gracioso com prazo controlado.
 * - Observabilidade estruturada sem expor payloads completos, tokens, chaves privadas ou telefones.
 */
import crypto from 'node:crypto';
import { sendWebPushNotification } from './webPushVapid.mjs';

function sha256Hex(v) {
  return crypto.createHash('sha256').update(String(v), 'utf8').digest('hex');
}

function formatBrl(cents) {
  return `R$ ${(Number(cents || 0) / 100).toFixed(2).replace('.', ',')}`;
}

export function computeRetryBackoffMs({
  attempt = 1,
  baseMs = 15_000,
  maxDelayMs = 300_000,
  jitterRatio = 0.2,
  retryAfterMs = null,
  randomFn = Math.random
} = {}) {
  const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1));
  const safeBase = Math.max(10, Number(baseMs) || 15_000);
  const safeMax = Math.max(safeBase, Number(maxDelayMs) || 300_000);
  const safeJitter = Math.max(0, Math.min(0.5, Number(jitterRatio ?? 0.2)));
  const expMs = Math.min(safeMax, safeBase * Math.pow(2, safeAttempt - 1));
  const rnd = Number(randomFn());
  const normalizedRnd = Number.isFinite(rnd) ? Math.max(0, Math.min(1, rnd)) : 0.5;
  const jitterFactor = 1 + ((normalizedRnd * 2 - 1) * safeJitter);
  const jittered = Math.round(expMs * jitterFactor);
  const withRetryAfter = Number.isFinite(Number(retryAfterMs)) && Number(retryAfterMs) > 0
    ? Math.max(jittered, Math.round(Number(retryAfterMs)))
    : jittered;
  return Math.max(1, Math.min(safeMax, withRetryAfter));
}

export class OrderNotificationService {
  constructor(engine, config = {}) {
    this.engine = engine;
    this.workerId = String(config.workerId || `push-worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
    this.vapidPublicKey = String(config.vapidPublicKey ?? process.env.VAPID_PUBLIC_KEY ?? '').trim() || null;
    this.vapidPrivateKey = String(config.vapidPrivateKey ?? process.env.VAPID_PRIVATE_KEY ?? '').trim() || null;
    this.vapidSubject = String(config.vapidSubject ?? process.env.VAPID_SUBJECT ?? 'mailto:contato@fornonobre.com.br').trim();
    this.pushTimeoutMs = Math.max(50, Number(config.pushTimeoutMs ?? process.env.WEB_PUSH_TIMEOUT_MS ?? 8000));
    this.pushRetryBaseMs = Math.max(10, Number(config.pushRetryBaseMs ?? process.env.PUSH_RETRY_BASE_MS ?? 15000));
    this.pushRetryMaxDelayMs = Math.max(this.pushRetryBaseMs, Number(config.pushRetryMaxDelayMs ?? process.env.PUSH_RETRY_MAX_DELAY_MS ?? 300000));
    this.pushRetryJitterRatio = Math.max(0, Math.min(0.5, Number(config.pushRetryJitterRatio ?? process.env.PUSH_RETRY_JITTER_RATIO ?? 0.2)));
    this.randomFn = typeof config.randomFn === 'function' ? config.randomFn : Math.random;
    this.pushMaxAttempts = Math.max(1, Number(config.pushMaxAttempts ?? process.env.PUSH_MAX_ATTEMPTS ?? 3));
    this.pushWorkerIntervalMs = Math.max(50, Number(config.pushWorkerIntervalMs ?? process.env.PUSH_WORKER_INTERVAL_MS ?? 5000));
    this.pushWorkerLeaseMs = Math.max(200, Number(config.pushWorkerLeaseMs ?? process.env.PUSH_WORKER_LEASE_MS ?? 30000));
    const defaultRenewMs = Math.max(60, Math.floor(this.pushWorkerLeaseMs / 3));
    this.pushWorkerRenewIntervalMs = Math.max(
      40,
      Number(config.pushWorkerRenewIntervalMs ?? process.env.PUSH_WORKER_RENEW_INTERVAL_MS ?? defaultRenewMs)
    );
    this.pushWorkerBatchSize = Math.max(1, Math.min(100, Number(config.pushWorkerBatchSize ?? process.env.PUSH_WORKER_BATCH_SIZE ?? 10)));
    this.pushWorkerConcurrency = Math.max(1, Math.min(10, Number(config.pushWorkerConcurrency ?? process.env.PUSH_WORKER_CONCURRENCY ?? 3)));
    this.pushWorkerShutdownTimeoutMs = Math.max(200, Number(config.pushWorkerShutdownTimeoutMs ?? process.env.PUSH_WORKER_SHUTDOWN_TIMEOUT_MS ?? 10000));
    this.autoStartPushWorker = config.autoStartPushWorker !== false;
    this.pushFetchImpl = config.pushFetchImpl || null;
    this.pushDnsLookupImpl = config.pushDnsLookupImpl || null;
    this.allowLocalHttpPush = Boolean(config.allowLocalHttpPush ?? (process.env.NODE_ENV !== 'production'));
    this.logger = config.logger || null;

    this.sseClients = new Set();
    this._processingPush = false;
    this._activeCyclePromise = null;
    this._workerTimer = null;
    this._activeRenewTimers = new Set();
    this._workerRunning = false;
    this._stopping = false;
    this._workerStats = {
      worker_id: this.workerId,
      cycles_executed: 0,
      claimed_total: 0,
      recovered_total: 0,
      leases_renewed_total: 0,
      leases_lost_total: 0,
      fencing_rejected_total: 0,
      dispatched_total: 0,
      retried_total: 0,
      failed_total: 0,
      expired_total: 0,
      db_errors_total: 0
    };

    this._heartbeatTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          if (client.res.writableEnded) {
            this.sseClients.delete(client);
            continue;
          }
          client.res.write(': keepalive\n\n');
        } catch {
          this.sseClients.delete(client);
        }
      }
    }, 25_000);
    this._heartbeatTimer.unref?.();
  }

  isVapidConfigured() {
    return Boolean(this.vapidPublicKey && this.vapidPrivateKey);
  }

  _sanitizeErrorForLog(err) {
    let msg = String(err?.message || 'PUSH_SEND_ERROR');
    for (const secret of [this.vapidPrivateKey, this.vapidPublicKey]) {
      if (secret && secret.length >= 6) {
        msg = msg.split(secret).join('[REDACTED_VAPID]');
      }
    }
    msg = msg.replace(/Bearer\s+[A-Za-z0-9._\-]{8,}/gi, 'Bearer [REDACTED]');
    msg = msg.replace(/(?:\+?\d[\d\s().\-]{7,}\d)/g, '[REDACTED_PHONE]');
    return msg.slice(0, 140);
  }

  _logSafe(level, event, details = {}) {
    if (typeof this.logger === 'function') {
      this.logger({ level, event, worker_id: this.workerId, timestamp: new Date().toISOString(), ...details });
    }
  }

  startWorker() {
    if (this._workerRunning || this._stopping) return;
    this._workerRunning = true;
    this._logSafe('info', 'push_worker_started', {
      interval_ms: this.pushWorkerIntervalMs,
      lease_ms: this.pushWorkerLeaseMs,
      renew_interval_ms: this.pushWorkerRenewIntervalMs,
      batch_size: this.pushWorkerBatchSize,
      concurrency: this.pushWorkerConcurrency,
      vapid_configured: this.isVapidConfigured()
    });
    setImmediate(() => {
      if (!this._stopping) {
        this.processPendingPushNotifications().catch((err) => {
          this._workerStats.db_errors_total += 1;
          this._logSafe('error', 'push_worker_boot_cycle_error', { error: this._sanitizeErrorForLog(err) });
        });
      }
    });
    this._workerTimer = setInterval(() => {
      if (!this._stopping) {
        this.processPendingPushNotifications().catch((err) => {
          this._workerStats.db_errors_total += 1;
          this._logSafe('error', 'push_worker_periodic_cycle_error', { error: this._sanitizeErrorForLog(err) });
        });
      }
    }, this.pushWorkerIntervalMs);
    this._workerTimer.unref?.();
  }

  /**
   * Encerramento gracioso controlado (Seção 9):
   * - Para imediatamente de reivindicar novos lotes.
   * - Aguarda o processamento ativo até `shutdownTimeoutMs` (enquanto renovações ativas protegem os eventos em curso).
   * - Limpa todos os timers de renovação ao concluir ou ao estourar o prazo, deixando leases não finalizados expirarem.
   */
  async stopWorker(timeoutMs = this.pushWorkerShutdownTimeoutMs) {
    this._stopping = true;
    this._workerRunning = false;
    if (this._workerTimer) {
      clearInterval(this._workerTimer);
      this._workerTimer = null;
    }
    if (this._activeCyclePromise) {
      let timerRef = null;
      try {
        await Promise.race([
          this._activeCyclePromise,
          new Promise((resolve) => {
            timerRef = setTimeout(resolve, Math.max(100, Number(timeoutMs) || this.pushWorkerShutdownTimeoutMs));
            timerRef.unref?.();
          })
        ]);
      } catch {
        // encerramento gracioso
      } finally {
        if (timerRef) clearTimeout(timerRef);
      }
    }
    for (const rt of this._activeRenewTimers) {
      clearInterval(rt);
    }
    this._activeRenewTimers.clear();
    this._logSafe('info', 'push_worker_stopped', { stats: this.getWorkerStats() });
  }

  getWorkerStats() {
    return {
      ...this._workerStats,
      running: this._workerRunning,
      interval_ms: this.pushWorkerIntervalMs,
      lease_ms: this.pushWorkerLeaseMs,
      renew_interval_ms: this.pushWorkerRenewIntervalMs,
      batch_size: this.pushWorkerBatchSize,
      concurrency: this.pushWorkerConcurrency,
      vapid_configured: this.isVapidConfigured()
    };
  }

  registerSseClient({ res, establishmentId, sessionJti = null, adminUserId = null }) {
    const client = {
      res,
      establishmentId: String(establishmentId || '*'),
      sessionJti: sessionJti ? String(sessionJti) : null,
      adminUserId: adminUserId ? String(adminUserId) : null,
      connectedAt: new Date().toISOString()
    };
    this.sseClients.add(client);
    res.on('close', () => {
      this.sseClients.delete(client);
    });
    res.on('error', () => {
      this.sseClients.delete(client);
    });
    this._writeSseEvent(client, 'connected', {
      connected_at: client.connectedAt,
      establishment_id: client.establishmentId,
      vapid_configured: this.isVapidConfigured()
    });
    return client;
  }

  closeStreamsForSessionJti(jti) {
    if (!jti) return;
    for (const client of this.sseClients) {
      if (client.sessionJti === String(jti)) {
        try {
          this._writeSseEvent(client, 'session_revoked', { reason: 'ADMIN_SESSION_REVOKED' });
          client.res.end();
        } catch {
          // ignore
        }
        this.sseClients.delete(client);
      }
    }
  }

  closeAll() {
    this._stopping = true;
    this._workerRunning = false;
    if (this._workerTimer) {
      clearInterval(this._workerTimer);
      this._workerTimer = null;
    }
    for (const rt of this._activeRenewTimers) {
      clearInterval(rt);
    }
    this._activeRenewTimers.clear();
    clearInterval(this._heartbeatTimer);
    for (const client of this.sseClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
  }

  _writeSseEvent(client, eventName, data) {
    if (client.res.writableEnded) {
      this.sseClients.delete(client);
      return false;
    }
    try {
      client.res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      this.sseClients.delete(client);
      return false;
    }
  }

  broadcastToEstablishment(establishmentId, eventName, data) {
    let delivered = 0;
    for (const client of this.sseClients) {
      if (client.establishmentId === '*' || client.establishmentId === establishmentId) {
        if (this._writeSseEvent(client, eventName, data)) {
          delivered += 1;
        }
      }
    }
    return delivered;
  }

  /**
   * Acionado SOMENTE APÓS O COMMIT da transação do pedido (Missão 19 — Transactional Outbox).
   */
  async onOrderCommitted(order, notificationOutbox = null) {
    if (!order || !order.id) return { ok: false };
    const nowIso = new Date().toISOString();
    const estId = String(order.establishment_id || this.engine.state.establishment.id);
    const sseEventId = notificationOutbox?.sse_event_id || `ntf-sse-${order.id}`;
    const summaryPayload = {
      order_id: order.id,
      public_code: order.public_code,
      establishment_id: estId,
      status: order.status,
      fulfillment_type: order.fulfillment_type,
      payment_method: order.payment_method,
      payment_status: order.payment_status,
      total_cents: order.total_cents,
      total_formatted: formatBrl(order.total_cents),
      customer_name: order.customer?.full_name || 'Cliente',
      items_count: Array.isArray(order.items) ? order.items.reduce((acc, it) => acc + Number(it.quantity || 1), 0) : 0,
      created_at: order.created_at || nowIso
    };

    const sanitizedOrder = this.engine._sanitizeOrderForResponse(order);
    const sseDelivered = this.broadcastToEstablishment(estId, 'order_created', {
      event_id: sseEventId,
      order: sanitizedOrder,
      summary: summaryPayload,
      emitted_at: nowIso
    });

    if (typeof this.engine?.dbStore?.updateNotificationEventStatus === 'function') {
      await this.engine.dbStore.updateNotificationEventStatus({
        id: sseEventId,
        status: 'dispatched',
        attempt_count: 1,
        last_error: null,
        next_retry_at: null,
        dispatched_at: nowIso,
        updated_at: nowIso
      });
    }

    const pushCount = Number(notificationOutbox?.push_events_count || 0);
    if (pushCount > 0 && this.isVapidConfigured() && !this._stopping) {
      setImmediate(() => {
        this.processPendingPushNotifications().catch((err) => {
          this._workerStats.db_errors_total += 1;
          this._logSafe('error', 'push_worker_post_commit_trigger_error', {
            order_id: order.id,
            error: this._sanitizeErrorForLog(err)
          });
        });
      });
    }

    return { ok: true, sse_event_id: sseEventId, sse_clients_notified: sseDelivered, push_events_count: pushCount };
  }

  /**
   * Compatibilidade legada: idempotente via dedup_key.
   */
  async onOrderPersisted(order) {
    if (!order || !order.id) return { ok: false };
    const nowIso = new Date().toISOString();
    const estId = String(order.establishment_id || this.engine.state.establishment.id);
    const summaryPayload = {
      order_id: order.id,
      public_code: order.public_code,
      establishment_id: estId,
      status: order.status,
      fulfillment_type: order.fulfillment_type,
      payment_method: order.payment_method,
      payment_status: order.payment_status,
      total_cents: order.total_cents,
      total_formatted: formatBrl(order.total_cents),
      customer_name: order.customer?.full_name || 'Cliente',
      items_count: Array.isArray(order.items) ? order.items.reduce((acc, it) => acc + Number(it.quantity || 1), 0) : 0,
      created_at: order.created_at || nowIso
    };

    const sseDedupKey = sha256Hex(`${order.id}:order_created:sse`);
    const sseEventId = `ntf-sse-${order.id}`;
    const sseEnq = await this.engine.dbStore.enqueueNotificationEvent({
      id: sseEventId,
      establishment_id: estId,
      order_id: order.id,
      public_code: order.public_code,
      event_type: 'order_created',
      channel: 'sse',
      target_subscription_id: null,
      dedup_key: sseDedupKey,
      status: 'pending',
      attempt_count: 0,
      max_attempts: 1,
      payload: summaryPayload,
      created_at: nowIso,
      updated_at: nowIso
    });

    if (!sseEnq.deduplicated) {
      const sanitizedOrder = this.engine._sanitizeOrderForResponse(order);
      this.broadcastToEstablishment(estId, 'order_created', {
        event_id: sseEventId,
        order: sanitizedOrder,
        summary: summaryPayload,
        emitted_at: nowIso
      });
      await this.engine.dbStore.updateNotificationEventStatus({
        id: sseEventId,
        status: 'dispatched',
        attempt_count: 1,
        last_error: null,
        next_retry_at: null,
        dispatched_at: nowIso,
        updated_at: nowIso
      });
    }

    const subsRes = await this.engine.dbStore.listActivePushSubscriptions(estId);
    const activeSubs = subsRes?.subscriptions || [];
    for (const sub of activeSubs) {
      const pushDedupKey = sha256Hex(`${order.id}:order_created:web_push:${sub.id}`);
      await this.engine.dbStore.enqueueNotificationEvent({
        id: `ntf-push-${pushDedupKey.slice(0, 24)}`,
        establishment_id: estId,
        order_id: order.id,
        public_code: order.public_code,
        event_type: 'order_created',
        channel: 'web_push',
        target_subscription_id: sub.id,
        dedup_key: pushDedupKey,
        status: 'pending',
        attempt_count: 0,
        max_attempts: this.pushMaxAttempts,
        payload: {
          title: `Novo Pedido #${order.public_code} — Forno Nobre`,
          body: `${summaryPayload.customer_name} • ${summaryPayload.total_formatted} (${order.fulfillment_type === 'delivery' ? 'Entrega' : 'Retirada'})`,
          order_id: order.id,
          public_code: order.public_code,
          url: '/#admin-orders',
          created_at: summaryPayload.created_at
        },
        created_at: nowIso,
        updated_at: nowIso
      });
    }

    if (activeSubs.length > 0 && this.isVapidConfigured() && !this._stopping) {
      setImmediate(() => {
        this.processPendingPushNotifications().catch((err) => {
          this._workerStats.db_errors_total += 1;
          this._logSafe('error', 'push_worker_trigger_error', { error: this._sanitizeErrorForLog(err) });
        });
      });
    }

    return { ok: true, sse_deduplicated: sseEnq.deduplicated, push_enqueued: activeSubs.length };
  }

  onOrderUpdated(order) {
    if (!order || !order.id) return;
    const estId = String(order.establishment_id || this.engine.state.establishment.id);
    const sanitizedOrder = this.engine._sanitizeOrderForResponse(order);
    this.broadcastToEstablishment(estId, 'order_updated', {
      order: sanitizedOrder,
      emitted_at: new Date().toISOString()
    });
  }

  /**
   * Finaliza/reagenda um evento comprovando propriedade via fencing token + claim token.
   */
  async _finalizeEventWithFencing(ev, updateFields) {
    const res = await this.engine.dbStore.updateNotificationEventStatus({
      id: ev.id,
      expected_claim_token: ev.claim_token,
      expected_fencing_token: Number(ev.fencing_token || 0),
      ...updateFields
    });
    if (res && res.fencing_rejected) {
      this._workerStats.fencing_rejected_total += 1;
      this._logSafe('warn', 'push_fencing_rejected', {
        event_id: ev.id,
        order_id: ev.order_id,
        fencing_token: ev.fencing_token,
        target_status: updateFields.status
      });
      return { updated: false, fencing_rejected: true };
    }
    return { updated: true, fencing_rejected: false };
  }

  async _processSingleClaimedEvent(ev, subsCache, leaseMs) {
    const estId = ev.establishment_id;
    if (!subsCache.has(estId)) {
      const sRes = await this.engine.dbStore.listActivePushSubscriptions(estId);
      subsCache.set(estId, new Map((sRes?.subscriptions || []).map((s) => [s.id, s])));
    }
    const sub = subsCache.get(estId).get(ev.target_subscription_id);
    const attempt = Number(ev.attempt_count || 0) + 1;
    const maxAttempts = Math.max(1, Number(ev.max_attempts || this.pushMaxAttempts));

    if (!sub || !sub.is_active) {
      const ts = new Date().toISOString();
      const fin = await this._finalizeEventWithFencing(ev, {
        status: 'expired_subscription',
        attempt_count: attempt,
        last_error: 'PUSH_SUBSCRIPTION_INACTIVE_OR_MISSING',
        next_retry_at: null,
        dispatched_at: null,
        updated_at: ts
      });
      if (fin.updated) {
        this._workerStats.expired_total += 1;
        this._logSafe('warn', 'push_subscription_expired', { event_id: ev.id, order_id: ev.order_id, fencing_token: ev.fencing_token });
      }
      return { outcome: fin.updated ? 'expired' : 'fencing_rejected' };
    }

    let leaseLost = false;
    let renewDbFailed = false;
    const abortCtrl = new AbortController();

    // Renovação periódica de lease enquanto este evento estiver em processamento ativo
    let renewInFlight = false;
    const renewIntervalMs = Math.max(40, Math.min(this.pushWorkerRenewIntervalMs, Math.floor(leaseMs / 2)));
    const renewTimer = typeof this.engine?.dbStore?.renewNotificationEventLease === 'function'
      ? setInterval(async () => {
          if (renewInFlight || leaseLost) return;
          renewInFlight = true;
          try {
            const rNowMs = Date.now();
            const rRes = await this.engine.dbStore.renewNotificationEventLease({
              id: ev.id,
              claim_token: ev.claim_token,
              fencing_token: Number(ev.fencing_token || 0),
              now_iso: new Date(rNowMs).toISOString(),
              lease_expires_at: new Date(rNowMs + leaseMs).toISOString()
            });
            if (!rRes?.renewed) {
              leaseLost = true;
              this._workerStats.leases_lost_total += 1;
              this._logSafe('warn', 'push_lease_lost', {
                event_id: ev.id,
                order_id: ev.order_id,
                fencing_token: ev.fencing_token
              });
              abortCtrl.abort(new Error('PUSH_LEASE_LOST'));
            } else {
              this._workerStats.leases_renewed_total += 1;
              this._logSafe('info', 'push_lease_renewed', {
                event_id: ev.id,
                order_id: ev.order_id,
                fencing_token: ev.fencing_token,
                lease_expires_at: rRes.lease_expires_at
              });
            }
          } catch (rErr) {
            renewDbFailed = true;
            this._workerStats.db_errors_total += 1;
            this._logSafe('error', 'push_lease_renew_db_error', {
              event_id: ev.id,
              order_id: ev.order_id,
              fencing_token: ev.fencing_token,
              error: this._sanitizeErrorForLog(rErr)
            });
          } finally {
            renewInFlight = false;
          }
        }, renewIntervalMs)
      : null;

    if (renewTimer) {
      renewTimer.unref?.();
      this._activeRenewTimers.add(renewTimer);
    }

    try {
      await sendWebPushNotification({
        subscription: sub,
        payload: ev.payload,
        vapidPublicKey: this.vapidPublicKey,
        vapidPrivateKey: this.vapidPrivateKey,
        vapidSubject: this.vapidSubject,
        timeoutMs: this.pushTimeoutMs,
        fetchImpl: this.pushFetchImpl,
        dnsLookupImpl: this.pushDnsLookupImpl || null,
        allowLocalHttp: this.allowLocalHttpPush,
        signal: abortCtrl.signal
      });

      if (leaseLost) {
        return { outcome: 'lease_lost' };
      }

      const ts = new Date().toISOString();
      try {
        const fin = await this._finalizeEventWithFencing(ev, {
          status: 'dispatched',
          attempt_count: attempt,
          last_error: null,
          next_retry_at: null,
          dispatched_at: ts,
          updated_at: ts
        });
        if (!fin.updated) {
          return { outcome: 'fencing_rejected' };
        }
        this._workerStats.dispatched_total += 1;
        this._logSafe('info', 'push_dispatched', {
          event_id: ev.id,
          order_id: ev.order_id,
          fencing_token: ev.fencing_token,
          attempt,
          renew_db_had_transient_error: renewDbFailed
        });
        return { outcome: 'dispatched' };
      } catch (finDbErr) {
        // Falha de banco na finalização: NÃO declara o evento como concluído; lease expirará para recuperação
        this._workerStats.db_errors_total += 1;
        this._logSafe('error', 'push_finalize_db_error', {
          event_id: ev.id,
          order_id: ev.order_id,
          fencing_token: ev.fencing_token,
          error: this._sanitizeErrorForLog(finDbErr)
        });
        return { outcome: 'db_error' };
      }
    } catch (err) {
      if (leaseLost || err?.message === 'PUSH_LEASE_LOST') {
        return { outcome: 'lease_lost' };
      }
      const ts = new Date().toISOString();
      const errCode = this._sanitizeErrorForLog(err);
      try {
        const errorCategory = String(err?.errorCategory || (err?.subscriptionExpired ? 'expired_subscription' : err?.transient ? 'transient_error' : 'permanent_error'));
        const errorClassification = err?.transient && !err?.permanent && !err?.subscriptionExpired ? 'transient' : 'permanent';

        if (err?.subscriptionExpired) {
          const fin = await this._finalizeEventWithFencing(ev, {
            status: 'expired_subscription',
            attempt_count: attempt,
            last_error: errCode,
            next_retry_at: null,
            dispatched_at: null,
            updated_at: ts
          });
          if (fin.updated) {
            try {
              await this.engine.dbStore.deactivatePushSubscription({
                endpoint: sub.endpoint,
                establishment_id: estId,
                last_error: errCode,
                now_iso: ts
              });
            } catch (deactErr) {
              this._workerStats.db_errors_total += 1;
              this._logSafe('error', 'push_deactivate_subscription_db_error', {
                event_id: ev.id,
                order_id: ev.order_id,
                fencing_token: ev.fencing_token,
                error: this._sanitizeErrorForLog(deactErr)
              });
            }
            this._workerStats.expired_total += 1;
            this._logSafe('warn', 'push_subscription_expired', {
              event_id: ev.id,
              order_id: ev.order_id,
              fencing_token: ev.fencing_token,
              attempt,
              max_attempts: maxAttempts,
              http_status: err?.httpStatus || null,
              error_category: errorCategory,
              error_classification: 'permanent',
              error: errCode
            });
            return { outcome: 'expired' };
          }
          return { outcome: 'fencing_rejected' };
        }
        if (err?.transient && !err?.permanent && attempt < maxAttempts) {
          const delayMs = computeRetryBackoffMs({
            attempt,
            baseMs: this.pushRetryBaseMs,
            maxDelayMs: this.pushRetryMaxDelayMs,
            jitterRatio: this.pushRetryJitterRatio,
            retryAfterMs: err?.retryAfterMs ?? null,
            randomFn: this.randomFn
          });
          const nextRetryIso = new Date(Date.now() + delayMs).toISOString();
          const fin = await this._finalizeEventWithFencing(ev, {
            status: 'pending',
            attempt_count: attempt,
            last_error: errCode,
            next_retry_at: nextRetryIso,
            dispatched_at: null,
            updated_at: ts
          });
          if (fin.updated) {
            this._workerStats.retried_total += 1;
            this._logSafe('warn', 'push_retry_scheduled', {
              event_id: ev.id,
              order_id: ev.order_id,
              fencing_token: ev.fencing_token,
              attempt,
              max_attempts: maxAttempts,
              retry_reason: errorCategory,
              error_category: errorCategory,
              error_classification: 'transient',
              backoff_ms: delayMs,
              next_retry_at: nextRetryIso,
              error: errCode
            });
            return { outcome: 'retried' };
          }
          return { outcome: 'fencing_rejected' };
        }
        const fin = await this._finalizeEventWithFencing(ev, {
          status: 'failed',
          attempt_count: attempt,
          last_error: errCode,
          next_retry_at: null,
          dispatched_at: null,
          updated_at: ts
        });
        if (fin.updated) {
          this._workerStats.failed_total += 1;
          this._logSafe('error', 'push_failed_permanent', {
            event_id: ev.id,
            order_id: ev.order_id,
            fencing_token: ev.fencing_token,
            attempt,
            max_attempts: maxAttempts,
            error_category: errorCategory,
            error_classification: errorClassification,
            exhausted_retries: Boolean(err?.transient && attempt >= maxAttempts),
            error: errCode
          });
          return { outcome: 'failed' };
        }
        return { outcome: 'fencing_rejected' };
      } catch (finDbErr) {
        this._workerStats.db_errors_total += 1;
        this._logSafe('error', 'push_finalize_db_error', {
          event_id: ev.id,
          order_id: ev.order_id,
          fencing_token: ev.fencing_token,
          error: this._sanitizeErrorForLog(finDbErr)
        });
        return { outcome: 'db_error' };
      }
    } finally {
      if (renewTimer) {
        clearInterval(renewTimer);
        this._activeRenewTimers.delete(renewTimer);
      }
    }
  }

  async processPendingPushNotifications({ limit = this.pushWorkerBatchSize, forceNowIso = null, leaseMs = this.pushWorkerLeaseMs } = {}) {
    if (this._processingPush || this._stopping) return { processed: 0, skipped_busy: true };
    if (!this.isVapidConfigured()) {
      return { processed: 0, dispatched: 0, retried: 0, failed: 0, expired: 0, skipped_vapid_unconfigured: true };
    }
    if (typeof this.engine?.dbStore?.claimPendingNotificationEvents !== 'function') {
      throw new Error('PUSH_WORKER_ATOMIC_CLAIM_REQUIRED');
    }

    this._processingPush = true;
    const effectiveLeaseMs = Math.max(200, Number(leaseMs) || this.pushWorkerLeaseMs);
    const runPromise = (async () => {
      let processed = 0;
      let dispatched = 0;
      let retried = 0;
      let failed = 0;
      let expired = 0;
      let fencingRejected = 0;
      let leaseLostCount = 0;
      let dbErrors = 0;

      const nowMs = forceNowIso ? Date.parse(forceNowIso) : Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const leaseExpiresIso = new Date(nowMs + effectiveLeaseMs).toISOString();

      const claimRes = await this.engine.dbStore.claimPendingNotificationEvents({
        channel: 'web_push',
        worker_id: this.workerId,
        claim_batch_nonce: crypto.randomUUID(),
        now_iso: nowIso,
        lease_expires_at: leaseExpiresIso,
        limit: Math.max(1, Math.min(100, Number(limit) || this.pushWorkerBatchSize))
      });
      const events = claimRes?.events || [];
      this._workerStats.cycles_executed += 1;
      this._workerStats.claimed_total += events.length;

      if (events.length === 0) {
        return { processed: 0, dispatched: 0, retried: 0, failed: 0, expired: 0, fencing_rejected: 0, lease_lost: 0, db_errors: 0 };
      }

      for (const ev of events) {
        if (ev.was_recovered) {
          this._workerStats.recovered_total += 1;
          this._logSafe('warn', 'push_event_recovered', {
            event_id: ev.id,
            order_id: ev.order_id,
            fencing_token: ev.fencing_token,
            lease_expires_at: ev.lease_expires_at
          });
        } else {
          this._logSafe('info', 'push_event_claimed', {
            event_id: ev.id,
            order_id: ev.order_id,
            fencing_token: ev.fencing_token,
            lease_expires_at: ev.lease_expires_at
          });
        }
      }

      // Pool de concorrência limitada (nunca ilimitada) para processar o lote dentro da janela de lease/renovação
      const subsCache = new Map();
      let cursor = 0;
      const workerCount = Math.min(this.pushWorkerConcurrency, events.length);
      const runners = Array.from({ length: workerCount }, async () => {
        while (cursor < events.length) {
          const ev = events[cursor++];
          processed += 1;
          const r = await this._processSingleClaimedEvent(ev, subsCache, effectiveLeaseMs);
          if (r.outcome === 'dispatched') dispatched += 1;
          else if (r.outcome === 'retried') retried += 1;
          else if (r.outcome === 'failed') failed += 1;
          else if (r.outcome === 'expired') expired += 1;
          else if (r.outcome === 'fencing_rejected') fencingRejected += 1;
          else if (r.outcome === 'lease_lost') leaseLostCount += 1;
          else if (r.outcome === 'db_error') dbErrors += 1;
        }
      });
      await Promise.all(runners);

      return {
        processed,
        dispatched,
        retried,
        failed,
        expired,
        fencing_rejected: fencingRejected,
        lease_lost: leaseLostCount,
        db_errors: dbErrors
      };
    })();

    this._activeCyclePromise = runPromise;
    try {
      return await runPromise;
    } finally {
      this._processingPush = false;
      this._activeCyclePromise = null;
    }
  }
}
