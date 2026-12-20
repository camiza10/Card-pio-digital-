// Apenas clusters PostgreSQL locais descartáveis. Supabase já fornece estes papéis e funções.
import pg from 'pg';
const url = new URL(process.env.DATABASE_URL);
if (process.env.NODE_ENV !== 'staging' || process.env.ARGON4_ALLOW_STAGING_HOMOLOGATION !== 'true'
    || url.hostname !== '127.0.0.1' || url.search || process.env.PGSERVICE) throw Error('LOCAL_STAGING_REQUIRED');
const db = new pg.Client({ connectionString: url.href });
await db.connect();
try {
  if ((await db.query("SELECT to_regclass('public.establishments') IS NOT NULL OR to_regnamespace('auth') IS NOT NULL AS populated")).rows[0].populated) throw Error('EMPTY_DATABASE_REQUIRED');
  await db.query(`
    BEGIN;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    END $$;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT (NULLIF(current_setting('request.jwt.claims',true),'')::jsonb ->> 'sub')::uuid
    $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claims',true),'')::jsonb ->> 'role'
    $$;
    GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
    COMMIT;
  `);
  console.log('PostgreSQL local preparado', (await db.query('SHOW server_version')).rows[0]);
} finally { await db.end(); }
