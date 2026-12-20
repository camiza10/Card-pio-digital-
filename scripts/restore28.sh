#!/usr/bin/env bash
# Aplicar somente em um novo destino vazio, com os papéis e auth já disponíveis.
set -euo pipefail
umask 077
: "${1:?arquivo absoluto}" "${PGHOST:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${RESTORE_HOST:?}" "${RESTORE_DB:?}" "${PROJECT_HOST:?}" "${PROJECT_DB:?}"
[[ "${RESTORE_CONFIRM:-}" = CARDAPIO_COPIA && "$PGHOST" = "$RESTORE_HOST" && "$PGDATABASE" = "$RESTORE_DB" ]]
[[ "$PGHOST" != "$PROJECT_HOST" || "$PGDATABASE" != "$PROJECT_DB" ]]
if [[ "$PGHOST" != 127.0.0.1 ]]; then
  [[ "${PGSSLMODE:-}" = verify-full && "${PGPORT:-5432}" = 5432 ]]
fi
unset PGSERVICE PGOPTIONS
[[ "$1" = /* && -f "$1.sha256" ]]
cd "$(dirname "$1")"
file=$(basename "$1")
[[ "$file" =~ ^cardapio-[0-9]+T[0-9]+Z-[0-9]+\.dump$ ]]
[[ "$(sha256sum "$file")" = "$(cat "$file.sha256")" ]]
[[ "$(psql -XwAt -v ON_ERROR_STOP=1 -c "SELECT current_database()")" = "$RESTORE_DB" ]]
[[ "$(psql -XwAt -v ON_ERROR_STOP=1 -c "SELECT to_regnamespace('auth') IS NOT NULL AND to_regnamespace('public') IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','S','v','m','f'))")" = t ]]
# PostgreSQL fornece public em bases novas. Conservar ACLs, políticas e comentário.
pg_restore --list "$file" | awk '!/ SCHEMA - public /' > "$file.restore-$$.list"
pg_restore --single-transaction --exit-on-error --no-owner --no-password --use-list="$file.restore-$$.list" --dbname="$PGDATABASE" "$file"
echo 'Restauração concluída no destino vazio. Verifique o destino e reconcilie os totais antes de qualquer troca.'
