import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';

// Supabase Root 2021 CA. Ao rodar a raiz, revisar o arquivo e a impressão digital juntos.
const fingerprint = '80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA';

export function verifySupabaseRoot(pem, now = Date.now()) {
  try {
    const root = new X509Certificate(pem);
    if (!root.ca || root.fingerprint256 !== fingerprint || !root.verify(root.publicKey) ||
        now < Date.parse(root.validFrom) || now >= Date.parse(root.validTo)) throw Error();
    // Devolver apenas a raiz validada, sem certificados adicionais concatenados.
    if (pem.trim().replaceAll('\r\n', '\n') !== root.toString().trim()) throw Error();
    return root.toString();
  } catch {
    throw Error('ARGON_DB_CA_INVALID');
  }
}

export function supabaseTls() {
  let pem;
  try {
    pem = readFileSync(new URL('./certs/prod-ca-2021.crt', import.meta.url), 'utf8');
  } catch {
    throw Error('ARGON_DB_CA_MISSING');
  }
  return {ca:verifySupabaseRoot(pem), minVersion:'TLSv1.2', rejectUnauthorized:true};
}
