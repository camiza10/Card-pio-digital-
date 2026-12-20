/**
 * ARGON 4 — MISSÃO 12: CARREGADOR SEGURO DE ARQUIVO .env LOCAL (ZERO DEPENDÊNCIAS EXTERNAS)
 *
 * Permite que o desenvolvedor no GitHub Codespaces (ou terminal mobile) utilize
 * tanto Codespaces Secrets (já injetados em `process.env`) quanto um arquivo `.env`
 * local (ignorado pelo `.gitignore`), sem sobrescrever variáveis já definidas no ambiente.
 * Nunca imprime valores de segredos no console.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ENV_PATH = path.resolve(__dirname, '../../.env');

export function loadDotEnvIfPresent(envFilePath = DEFAULT_ENV_PATH) {
  if (!fs.existsSync(envFilePath)) {
    return { loaded: false, keysLoaded: [] };
  }
  const content = fs.readFileSync(envFilePath, 'utf8');
  const keysLoaded = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let val = cleaned.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
      keysLoaded.push(key);
    }
  }
  return { loaded: true, keysLoaded };
}
