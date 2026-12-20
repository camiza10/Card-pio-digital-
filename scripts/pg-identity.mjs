/**
 * ARGON 4 — NEON MISSÃO 25.2 (AUD-25-04 / R2): VALIDAÇÃO CENTRALIZADA DE IDENTIDADE DE BANCOS POSTGRESQL
 *
 * Regras conservadoras:
 *  - Normaliza hostname (lowercase, sem colchetes IPv6, sem ponto final DNS).
 *  - Converte TODAS as representações IPv4-mapped IPv6 (comprimidas, expandidas, hex ou decimal,
 *    como ::ffff:127.0.0.1, ::ffff:127.0.0.2, ::ffff:7f00:1, ::ffff:7f00:2, 0:0:0:0:0:ffff:7f00:2)
 *    para seu IPv4 correspondente antes da comparação.
 *  - Normaliza TODO o intervalo IPv4 127.0.0.0/8, localhost e ::1 (comprimido ou expandido)
 *    para a identidade canônica única `__loopback__`.
 *  - Rejeita formatos inválidos / malformados (não permite tratá-los como destinos distintos válidos).
 *  - Normaliza porta padrão (5432) e valida faixa numérica 1..65535.
 *  - Decodifica percent-encoding do nome do database (ex.: %70ostgres -> postgres) em lowercase.
 *  - Ignora intencionalmente query params (schema, options, sslmode, application_name, etc.) na identidade do banco.
 *
 * Limitação operacional documentada:
 *  - A comparação sintática/normalizada de URLs não comprova, por si só, que dois hostnames DNS ou proxies
 *    distintos não roteiam para a mesma instância PostgreSQL. A separação física dos bancos em staging deve ser
 *    garantida também na configuração operacional do provedor.
 */
import net from 'node:net';

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function expandIpv6ToHextets(rawIpv6) {
  let addr = String(rawIpv6 || '').trim().toLowerCase();
  if (!addr || addr.includes('%')) return null;

  // Converter eventual sufixo IPv4 pontilhado (ex.: ::ffff:127.0.0.2) em dois hextets
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const ipv4Tail = addr.slice(lastColon + 1);
    if (!net.isIPv4(ipv4Tail)) return null;
    const octs = ipv4Tail.split('.').map((n) => Number(n));
    const h6 = ((octs[0] << 8) | octs[1]).toString(16);
    const h7 = ((octs[2] << 8) | octs[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${h6}:${h7}`;
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
    if (groups.length !== 8) return null;
  }

  const hextets = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    hextets.push(parseInt(g, 16));
  }
  return hextets;
}

export function normalizePostgresHost(rawHost, varName = 'DATABASE_URL') {
  let host = String(rawHost || '').trim().toLowerCase();
  if (!host) {
    throw new Error(`${varName}_INVALID_HOST: Host vazio ou ausente.`);
  }

  const hadBrackets = host.startsWith('[') || host.endsWith(']');
  if (hadBrackets) {
    if (!(host.startsWith('[') && host.endsWith(']'))) {
      throw new Error(`${varName}_INVALID_HOST: Colchetes IPv6 malformados.`);
    }
    host = host.slice(1, -1);
    if (!net.isIPv6(host)) {
      throw new Error(`${varName}_INVALID_HOST: Endereço IPv6 inválido.`);
    }
  }

  // Hostname sem colchetes: remover ponto final DNS (FQDN)
  if (!hadBrackets && !host.includes(':')) {
    host = host.replace(/\.+$/, '');
  }
  if (!host) {
    throw new Error(`${varName}_INVALID_HOST: Host vazio após normalização.`);
  }

  if (host === 'localhost') {
    return '__loopback__';
  }

  if (net.isIPv4(host)) {
    const octs = host.split('.').map((n) => Number(n));
    if (octs[0] === 127) {
      return '__loopback__';
    }
    return octs.join('.');
  }

  if (host.includes(':') || net.isIPv6(host)) {
    const hextets = expandIpv6ToHextets(host);
    if (!hextets) {
      throw new Error(`${varName}_INVALID_HOST: Endereço IPv6 malformado (${rawHost}).`);
    }
    // ::1 (0:0:0:0:0:0:0:1)
    if (
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1
    ) {
      return '__loopback__';
    }
    // IPv4-mapped IPv6 (0:0:0:0:0:ffff:XXXX:XXXX)
    if (
      hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 &&
      hextets[4] === 0 && hextets[5] === 0xffff
    ) {
      const a = (hextets[6] >> 8) & 0xff;
      const b = hextets[6] & 0xff;
      const c = (hextets[7] >> 8) & 0xff;
      const d = hextets[7] & 0xff;
      if (a === 127) {
        return '__loopback__';
      }
      return `${a}.${b}.${c}.${d}`;
    }
    return hextets.map((h) => h.toString(16).padStart(4, '0')).join(':');
  }

  if (!HOSTNAME_RE.test(host)) {
    throw new Error(`${varName}_INVALID_HOST: Hostname inválido (${rawHost}).`);
  }
  return host;
}

export function parsePostgresIdentity(rawUrl, varName = 'DATABASE_URL') {
  const clean = String(rawUrl || '').trim();
  if (!clean) {
    throw new Error(`${varName}_REQUIRED: Variável obrigatória ausente.`);
  }
  let u;
  try {
    u = new URL(clean);
  } catch {
    throw new Error(`${varName}_INVALID_URL: Formato de URL PostgreSQL inválido.`);
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'postgres:' && proto !== 'postgresql:') {
    throw new Error(`${varName}_INVALID_PROTOCOL: Protocolo esperado postgres:// ou postgresql://.`);
  }

  const rawHost = String(u.hostname || '').trim();
  const host = normalizePostgresHost(rawHost, varName);

  let port = '5432';
  if (u.port) {
    const portNum = Number(u.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`${varName}_INVALID_PORT: Porta PostgreSQL inválida.`);
    }
    port = String(portNum);
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(String(u.pathname || ''));
  } catch {
    throw new Error(`${varName}_INVALID_DATABASE_ENCODING: Percent-encoding inválido no nome do database.`);
  }
  const database = decodedPath.replace(/^\/+/, '').replace(/\/+$/, '').trim().toLowerCase();

  if (!host || !database) {
    throw new Error(`${varName}_INCOMPLETE_TARGET: Host e nome do database são obrigatórios.`);
  }

  const key = `${host}:${port}/${database}`;
  return {
    raw_host: rawHost.toLowerCase(),
    host,
    port,
    database,
    key
  };
}

export function assertDistinctPostgresTargets(entries) {
  const parsed = {};
  const seen = new Map();
  for (const [varName, rawUrl] of Object.entries(entries || {})) {
    const id = parsePostgresIdentity(rawUrl, varName);
    if (seen.has(id.key)) {
      const other = seen.get(id.key);
      throw new Error(
        `DUPLICATE_DATABASE_TARGET_FORBIDDEN: ${varName} aponta para o mesmo banco de ${other} (${id.key}).`
      );
    }
    seen.set(id.key, varName);
    parsed[varName] = id;
  }
  return parsed;
}
