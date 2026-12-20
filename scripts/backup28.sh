#!/usr/bin/env bash
# Agendar sob conta dedicada com libpq configurado e volume cifrado.
set -euo pipefail
umask 077
: "${PGHOST:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PROJECT_HOST:?}" "${PROJECT_DB:?}" "${BACKUP_DIR:?}"
[[ "$PGHOST" = "$PROJECT_HOST" && "$PGDATABASE" = "$PROJECT_DB" ]] || exit 2
[[ "$BACKUP_DIR" = /* ]] || exit 2
if [[ "$PGHOST" != 127.0.0.1 ]]; then
  [[ "${PGSSLMODE:-}" = verify-full && "${PGPORT:-5432}" = 5432 ]] || exit 2
fi
unset PGSERVICE PGOPTIONS
mkdir -p "$BACKUP_DIR"
cd "$BACKUP_DIR"
file="cardapio-$(date -u +%Y%m%dT%H%M%SZ)-$$.dump"
[[ "$(psql -XwAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM public.establishments WHERE external_id IS NOT NULL")" = 1 ]]
pg_dump --no-password --format=custom --no-owner --schema=public --file="$file.partial"
pg_restore --list "$file.partial" > "$file.list"
grep -q 'TABLE DATA public orders ' "$file.list"
grep -q 'TABLE DATA public order_notification_events ' "$file.list"
mv "$file.partial" "$file"
sha256sum "$file" > "$file.sha256"
sha256sum -c "$file.sha256"
echo 'Backup de public íntegro no disco. Restaure numa cópia e valide o conteúdo periodicamente.'
