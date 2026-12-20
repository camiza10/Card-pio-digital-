/**
 * ARGON 4 — MISSÃO 03: SCRIPT OFICIAL DE TESTE DE CARGA E ESTABILIDADE (k6)
 *
 * Cenários configurados conforme Seção 7 da Missão 03:
 *  - stage_10_users_2m:  10 usuários virtuais (VUs) por 2 minutos
 *  - stage_25_users_5m:  25 usuários virtuais (VUs) por 5 minutos
 *  - stage_50_users_5m:  50 usuários virtuais (VUs) por 5 minutos
 *  - stage_100_users_5m: 100 usuários virtuais (VUs) por 5 minutos
 *  - stage_soak_15m:     50 usuários virtuais (VUs) por 15 minutos (estabilidade prolongada)
 *
 * Como executar no ambiente de staging/homologação com k6 instalado:
 *   BASE_URL=http://localhost:3000 k6 run scripts/k6-homologation-load-test.js
 */
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  scenarios: {
    stage_10_users_2m: {
      executor: 'constant-vus',
      vus: 10,
      duration: '2m',
      startTime: '0s'
    },
    stage_25_users_5m: {
      executor: 'constant-vus',
      vus: 25,
      duration: '5m',
      startTime: '2m'
    },
    stage_50_users_5m: {
      executor: 'constant-vus',
      vus: 50,
      duration: '5m',
      startTime: '7m'
    },
    stage_100_users_5m: {
      executor: 'constant-vus',
      vus: 100,
      duration: '5m',
      startTime: '12m'
    },
    stage_soak_15m: {
      executor: 'constant-vus',
      vus: 50,
      duration: '15m',
      startTime: '17m'
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(50)<150', 'p(95)<400', 'p(99)<800']
  }
};

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

export default function () {
  const vuId = __VU;
  const iterId = __ITER;
  const idemKey = `idem-k6-vu${vuId}-iter${iterId}-${Date.now()}`;
  const phoneDigits = `1299${String(1000000 + ((vuId * 10000 + iterId) % 8999999)).slice(0, 7)}`;

  const payload = JSON.stringify({
    idempotency_key: idemKey,
    fulfillment_type: iterId % 2 === 0 ? 'delivery' : 'pickup',
    payment_method: iterId % 3 === 0 ? 'pix' : 'card_on_delivery',
    customer: {
      full_name: `Cliente Homologacao VU${vuId}`,
      phone: phoneDigits
    },
    address:
      iterId % 2 === 0
        ? {
            neighborhood: 'Itaguá',
            street: `Rua Homologacao ${vuId}`,
            street_number: String(100 + (iterId % 500)),
            complement: `Bloco ${vuId}`,
            reference_point: 'Teste de Carga k6'
          }
        : null,
    items: [
      {
        product_id: 'prod-calabresa-artesanal',
        quantity: 1 + (iterId % 2),
        pizza_size_code: 'grande',
        selected_flavor_ids: ['flav-calabresa-artesanal'],
        selected_crust_id: 'crust-none',
        item_notes: `VU ${vuId} Iter ${iterId}`
      }
    ]
  });

  const res = http.post(`${BASE_URL}/api/orders`, payload, {
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idemKey,
      'X-Correlation-Id': `corr-k6-${vuId}-${iterId}`
    }
  });

  check(res, {
    'status is 201 Created': (r) => r.status === 201,
    'order is persisted': (r) => r.json('persisted') === true,
    'has X-Correlation-Id header': (r) => Boolean(r.headers['X-Correlation-Id'])
  });

  sleep(0.5);
}
