import pg from 'pg';

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error('Falta DATABASE_URL');

// Railway Postgres interno no necesita SSL; el público sí. Se activa con DATABASE_SSL=true.
export const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

const SCHEMA = `
create table if not exists groups (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  url text not null unique,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists posts (
  id uuid primary key default gen_random_uuid(),
  content text not null,
  image_urls text[] not null default '{}',
  created_at timestamptz not null default now()
);

create table if not exists tasks (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references posts(id) on delete cascade,
  group_id uuid not null references groups(id) on delete cascade,
  content_variant text,
  scheduled_at timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'done', 'failed')),
  attempts int not null default 0,
  error text,
  done_at timestamptz,
  created_at timestamptz not null default now()
);

alter table tasks add column if not exists started_at timestamptz;

-- Espera aleatoria entre grupos elegida al programar (segundos). Null en publicaciones antiguas.
alter table posts add column if not exists min_gap_sec int;
alter table posts add column if not exists max_gap_sec int;

create index if not exists tasks_status_scheduled_idx on tasks (status, scheduled_at);

-- Imágenes subidas desde el panel. Se guardan en Postgres para no depender de un disco persistente.
create table if not exists images (
  id uuid primary key default gen_random_uuid(),
  mime text not null,
  size int not null,
  data bytea not null,
  created_at timestamptz not null default now()
);
`;

export async function migrate() {
  await pool.query(SCHEMA);
}
