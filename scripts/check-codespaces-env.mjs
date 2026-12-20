/**
 * ARGON 4 — MISSÃO 12: DIAGNÓSTICO SEGURO DO AMBIENTE GITHUB CODESPACES E SUPABASE
 *
 * Verifica prontidão do ambiente sem jamais exibir senhas, tokens ou chaves no terminal:
 * - Versão do Node.js e presença de `package-lock.json`
 * - Instalação do pacote `pg` (`node_modules/pg`)
 * - Integridade das 14 migrations (`0001` a `0014`)
 * - Status das variáveis de ambiente (`DATABASE_DRIVER`, `DATABASE_URL`, `ADMIN_API_TOKEN`, `SESSION_SECRET`)
 * - Detecção de URL pública encaminhada do GitHub Codespaces (`CODESPACE_NAME` + `GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvIfPresent } from '../server/src/envLoader.mjs';
import { isSecretConfiguredAndSafe } from '../server/src/index.mjs';
import { verifyMigrationsDirectory } from './verify-migrations-order.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

loadDotEnvIfPresent(path.join(projectRoot, '.env'));

let pgInstalled = false;
try {
  await import('pg');
  pgInstalled = true;
} catch {
  pgInstalled = false;
}

const hasPackageLock = fs.existsSync(path.join(projectRoot, 'package-lock.json'));
const hasDevcontainer = fs.existsSync(path.join(projectRoot, '.devcontainer/devcontainer.json'));
const hasGitignore = fs.existsSync(path.join(projectRoot, '.gitignore'));
const migrationsReport = verifyMigrationsDirectory();

const driver = String(process.env.DATABASE_DRIVER || 'sqlite').trim().toLowerCase();
const rawDbUrl = String(process.env.DATABASE_URL || '').trim();
const hasValidPgUrlFormat = /^postgres(ql)?:\/\/[^:]+:[^@]+@[^:/]+(:\d+)?\/.+/i.test(rawDbUrl);
const isPlaceholderDbUrl = rawDbUrl.includes('projeto-ficticio-exemplo') || rawDbUrl.includes('senha_ficticia');

const codespaceName = process.env.CODESPACE_NAME || null;
const forwardingDomain = process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev';
const port = Number(process.env.PORT || 3000);
const forwardedUrl = codespaceName ? `https://${codespaceName}-${port}.${forwardingDomain}` : `http://localhost:${port}`;

const report = {
  ok: migrationsReport.ok && hasDevcontainer && hasGitignore,
  node_version: process.version,
  codespaces_detected: Boolean(codespaceName),
  preview_url: forwardedUrl,
  files: {
    devcontainer_json: hasDevcontainer,
    gitignore: hasGitignore,
    package_lock_json: hasPackageLock,
    pg_driver_installed: pgInstalled
  },
  migrations: {
    ok: migrationsReport.ok,
    count: migrationsReport.count
  },
  environment_status_redacted: {
    NODE_ENV: process.env.NODE_ENV || 'development',
    DATABASE_DRIVER: driver,
    DATABASE_URL_CONFIGURED: Boolean(rawDbUrl) && hasValidPgUrlFormat && !isPlaceholderDbUrl,
    ADMIN_API_TOKEN_SAFE: isSecretConfiguredAndSafe(process.env.ADMIN_API_TOKEN),
    SESSION_SECRET_SAFE: isSecretConfiguredAndSafe(process.env.SESSION_SECRET),
    META_CAPI_ACCESS_TOKEN_SAFE: isSecretConfiguredAndSafe(process.env.META_CAPI_ACCESS_TOKEN, 16),
    DEPRECATED_META_CONVERSIONS_API_ACCESS_TOKEN_SET: Boolean(process.env.META_CONVERSIONS_API_ACCESS_TOKEN)
  },
  next_commands: !pgInstalled
    ? ['npm install', 'npm run check:env']
    : driver === 'postgres' && (!hasValidPgUrlFormat || isPlaceholderDbUrl)
      ? ['Configure DATABASE_URL real do Supabase de homologação nos Secrets/.env', 'npm run homolog:pg', 'npm run test:pg:rls']
      : ['npm test', 'npm start']
};

console.log(JSON.stringify(report, null, 2));
