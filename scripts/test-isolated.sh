#!/usr/bin/env bash
# Não reutiliza banco, permissões nem credenciais do operador.
set -euo pipefail
umask 077
export PATH="${PG_BIN:-$(pg_config --bindir)}:$PATH"
unset WHATSAPP_API_BASE_URL WHATSAPP_CLOUD_ENABLED WHATSAPP_PHONE_NUMBER_ID WHATSAPP_BUSINESS_ACCOUNT_ID WHATSAPP_APP_SECRET WHATSAPP_POLICY_SECRET WHATSAPP_TEMPLATES_ENABLED WHATSAPP_MERCHANT_RECIPIENT_PHONE
unset CARDAPIO_PROJECT_REF PROJECT_DB PROJECT_HOST CARDAPIO_CONFIRM PG_SSL_REJECT_UNAUTHORIZED
unset PGHOST PGSERVICE PGSERVICEFILE PGOPTIONS PGSSLMODE PGPORT PGPASSWORD PGUSER PGDATABASE ADMIN_OWNER_EMAIL ADMIN_OWNER_PASSWORD WHATSAPP_ACCESS_TOKEN META_CAPI_ACCESS_TOKEN VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY
if [[ -f .env ]]; then echo 'Use uma cópia limpa sem .env para a suíte isolada.' >&2; exit 1; fi
base=$(mktemp -d /tmp/argon28.XXXXXX)
export PG28_CTL="$(command -v pg_ctl)" PG28_DATA="$base/db"
port=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
openssl rand -hex 32 > "$base/pass"
initdb -U argon28 -D "$PG28_DATA" --auth=scram-sha-256 --pwfile="$base/pass" --locale=C -E UTF8 >/dev/null
pg_ctl -D "$PG28_DATA" -l "$base/server.log" -o "-h 127.0.0.1 -p $port -k $base" -w start
cleanup() {
  if [[ -f "$PG28_DATA/postmaster.pid" ]]; then pg_ctl -D "$PG28_DATA" -m fast -w stop || return; fi
  if [[ "$base" =~ ^/tmp/argon28\.[A-Za-z0-9]+$ ]]; then node -e "require('node:fs').rmSync(process.argv[1],{recursive:true,force:true})" "$base"; fi
}
trap cleanup EXIT
export NODE_ENV=staging DATABASE_DRIVER=postgres ARGON4_ALLOW_STAGING_HOMOLOGATION=true
export ADMIN_API_TOKEN="$(openssl rand -hex 32)" SESSION_SECRET="$(openssl rand -hex 32)"
root="postgresql://argon28:$(cat "$base/pass")@127.0.0.1:$port"
export PGPASSWORD="$(cat "$base/pass")" PGHOST=127.0.0.1 PGPORT="$port" PGUSER=argon28
if [[ $# == 0 ]]; then set -- m26 m27 m28; fi
i=100
for task in "$@"; do
 case "$task" in m26|m27|m28|m29|m30|m301|m302|m26:browser|m27:browser|m28:browser|m26:dist|pg:rls) ;; *) exit 2;; esac
 i=$((i+1))
 createdb "missao26_$i"
 export DATABASE_URL="$root/missao26_$i"
 npm run migrate:pg
 npm run migrate:pg
 if [[ "$task" == m302 ]]; then
   # Material de teste efêmero, somente no cluster local descartável.
   openssl req -new -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Argon Local Test CA' \
     -addext 'basicConstraints=critical,CA:TRUE' -keyout "$base/ca.key" -out "$base/ca.crt" 2>/dev/null
   openssl req -new -newkey rsa:2048 -nodes -subj '/CN=localhost' \
     -keyout "$PG28_DATA/server.key" -out "$base/server.csr" 2>/dev/null
   echo 'subjectAltName=IP:127.0.0.1,DNS:localhost' > "$base/ext"
   openssl x509 -req -in "$base/server.csr" -CA "$base/ca.crt" -CAkey "$base/ca.key" \
     -CAcreateserial -out "$PG28_DATA/server.crt" -days 1 -extfile "$base/ext"
   cat "$base/ca.crt" >> "$PG28_DATA/server.crt"
   echo 'ssl = on' >> "$PG28_DATA/postgresql.conf"
   pg_ctl -D "$PG28_DATA" -l "$base/server.log" -m fast -w restart
   export LOCAL_TEST_ROOT="$base/ca.crt"
 fi
 npm run "test:$task"
done
