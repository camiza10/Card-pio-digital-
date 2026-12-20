/**
 * ARGON 4 — NEON MISSÃO 17.1: AUTENTICAÇÃO POR SENHA ADMINISTRATIVA (SCRYPT + TIMING-SAFE)
 * - Armazena apenas hash scrypt (N=16384, r=8, p=1, keylen=64) + salt aleatório de 16 bytes.
 * - Comparação sempre em tempo constante (`crypto.timingSafeEqual`).
 * - Recusa senhas fracas ou menores que 8 caracteres.
 */
import crypto from 'node:crypto';

const FORBIDDEN_WEAK_PASSWORDS = new Set([
  '123456',
  '12345678',
  '123456789',
  'password',
  'admin',
  'admin123',
  'admin1234',
  'pizzaria',
  'qwerty123',
  'changeme'
]);

const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

export function normalizeAdminEmail(email) {
  return String(email || '').trim().toLowerCase();
}

export function isStrongAdminPassword(password) {
  const raw = String(password || '');
  if (raw.length < 8) return false;
  if (FORBIDDEN_WEAK_PASSWORDS.has(raw.toLowerCase())) return false;
  return true;
}

export function hashAdminPassword(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  const raw = String(password || '');
  if (!isStrongAdminPassword(raw)) {
    throw new Error('WEAK_ADMIN_PASSWORD');
  }
  const derived = crypto.scryptSync(raw, saltHex, SCRYPT_KEYLEN, SCRYPT_OPTIONS).toString('hex');
  return {
    password_hash: derived,
    password_salt: saltHex
  };
}

export function verifyAdminPassword(password, storedHashHex, saltHex) {
  if (!password || !storedHashHex || !saltHex) return false;
  try {
    const derivedBuf = crypto.scryptSync(String(password), String(saltHex), SCRYPT_KEYLEN, SCRYPT_OPTIONS);
    const storedBuf = Buffer.from(String(storedHashHex), 'hex');
    if (derivedBuf.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, storedBuf);
  } catch {
    return false;
  }
}
