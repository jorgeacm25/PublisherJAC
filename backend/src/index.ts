import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { migrate, pool } from './db.js';

const {
  PORT = '3000',
  API_KEY,
  MAX_PER_DAY = '10',
  MIN_GAP_MIN = '15',
  MAX_GAP_MIN = '40',
} = process.env;

if (!API_KEY) throw new Error('Falta API_KEY');

const maxPerDay = Number(MAX_PER_DAY);
const minGapMs = Number(MIN_GAP_MIN) * 60_000;
const maxGapMs = Number(MAX_GAP_MIN) * 60_000;
const STALE_RUNNING_MIN = 10;
// Hora (UTC) a la que empieza el día siguiente cuando se llena el cupo diario. 14 UTC = 9:00 en Cuba (UTC-5)
const NEXT_DAY_START_HOUR_UTC = 14;

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

app.get('/health', (_req, res) => res.json({ ok: true }));

// --- Autenticación simple por clave (solo rutas de la API) ---
const requireKey = (req: Request, res: Response, next: NextFunction) => {
  if (req.header('x-api-key') !== API_KEY) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  next();
};

const api = express.Router();
api.use(requireKey);

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

// --- Grupos ---
api.get(
  '/groups',
  wrap(async (_req, res) => {
    const { rows } = await pool.query('select * from groups order by created_at');
    res.json(rows);
  }),
);

const groupSchema = z.object({
  name: z.string().min(1),
  url: z
    .string()
    .url()
    .refine((u) => u.includes('facebook.com/groups/'), {
      message: 'La URL debe ser de un grupo de Facebook',
    }),
});

api.post(
  '/groups',
  wrap(async (req, res) => {
    const parsed = groupSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    try {
      const { rows } = await pool.query(
        'insert into groups (name, url) values ($1, $2) returning *',
        [parsed.data.name, parsed.data.url],
      );
      res.status(201).json(rows[0]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        return res.status(409).json({ error: 'Ese grupo ya existe' });
      }
      throw e;
    }
  }),
);

api.patch(
  '/groups/:id',
  wrap(async (req, res) => {
    const parsed = z.object({ active: z.boolean() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { rows } = await pool.query('update groups set active = $1 where id = $2 returning *', [
      parsed.data.active,
      req.params.id,
    ]);
    if (!rows[0]) return res.status(404).json({ error: 'Grupo no encontrado' });
    res.json(rows[0]);
  }),
);

// --- Publicaciones: crea el post y una tarea por grupo con horas escalonadas ---
const postSchema = z.object({
  content: z.string().min(1),
  imageUrls: z.array(z.string().url()).default([]),
  groupIds: z.array(z.string().uuid()).min(1),
  // Texto distinto por grupo (opcional): { [groupId]: 'texto' }
  variants: z.record(z.string()).default({}),
});

const randomBetween = (min: number, max: number) => min + Math.random() * (max - min);

function nextDayStart(from: Date): Date {
  const d = new Date(from);
  d.setUTCDate(d.getUTCDate() + 1);
  d.setUTCHours(NEXT_DAY_START_HOUR_UTC, Math.floor(randomBetween(0, 30)), 0, 0);
  return d;
}

/** Reparte N tareas en el tiempo, con huecos aleatorios y un máximo por día. */
function buildSchedule(count: number): Date[] {
  const times: Date[] = [];
  let cursor = new Date(Date.now() + randomBetween(60_000, 5 * 60_000));
  let inDay = 0;
  for (let i = 0; i < count; i++) {
    if (inDay >= maxPerDay) {
      cursor = nextDayStart(cursor);
      inDay = 0;
    }
    times.push(new Date(cursor));
    inDay++;
    cursor = new Date(cursor.getTime() + randomBetween(minGapMs, maxGapMs));
  }
  return times;
}

api.post(
  '/posts',
  wrap(async (req, res) => {
    const parsed = postSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { content, imageUrls, groupIds, variants } = parsed.data;

    // Orden aleatorio de grupos para no seguir siempre el mismo patrón
    const shuffled = [...groupIds].sort(() => Math.random() - 0.5);
    const schedule = buildSchedule(shuffled.length);

    const client = await pool.connect();
    try {
      await client.query('begin');
      const { rows: postRows } = await client.query(
        'insert into posts (content, image_urls) values ($1, $2) returning *',
        [content, imageUrls],
      );
      const post = postRows[0];
      const tasks = [];
      for (let i = 0; i < shuffled.length; i++) {
        const { rows } = await client.query(
          `insert into tasks (post_id, group_id, content_variant, scheduled_at)
           values ($1, $2, $3, $4) returning *`,
          [post.id, shuffled[i], variants[shuffled[i]] ?? null, schedule[i]],
        );
        tasks.push(rows[0]);
      }
      await client.query('commit');
      res.status(201).json({ post, tasks });
    } catch (e) {
      await client.query('rollback');
      if ((e as { code?: string }).code === '23503') {
        return res.status(400).json({ error: 'Alguno de los grupos no existe' });
      }
      throw e;
    } finally {
      client.release();
    }
  }),
);

// --- Panel: estado de las tareas ---
api.get(
  '/tasks',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(`
      select t.id, t.status, t.scheduled_at, t.done_at, t.attempts, t.error,
             json_build_object('name', g.name, 'url', g.url) as groups,
             json_build_object('content', p.content) as posts
      from tasks t
      join groups g on g.id = t.group_id
      join posts p on p.id = t.post_id
      order by t.scheduled_at desc
      limit 200
    `);
    res.json(rows);
  }),
);

// --- Extensión: pedir la siguiente tarea vencida ---
api.get(
  '/tasks/next',
  wrap(async (_req, res) => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      // Serializa a los pedidos simultáneos de la extensión
      await client.query('select pg_advisory_xact_lock(727001)');

      // Recuperar tareas atascadas en 'running'
      await client.query(
        `update tasks set status = 'pending'
         where status = 'running' and started_at < now() - ($1 || ' minutes')::interval`,
        [STALE_RUNNING_MIN],
      );

      const { rows: running } = await client.query(
        "select 1 from tasks where status = 'running' limit 1",
      );
      const { rows: quota } = await client.query(
        `select count(*)::int as n from tasks
         where status = 'done' and done_at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'`,
      );
      if (running.length || quota[0].n >= maxPerDay) {
        await client.query('commit');
        return res.json({ task: null });
      }

      const { rows } = await client.query(
        `update tasks set status = 'running', attempts = attempts + 1, started_at = now()
         where id = (
           select t.id from tasks t
           join groups g on g.id = t.group_id
           where t.status = 'pending' and t.scheduled_at <= now() and g.active
           order by t.scheduled_at limit 1
         )
         returning id, group_id, post_id, content_variant`,
      );
      await client.query('commit');
      if (!rows[0]) return res.json({ task: null });

      const t = rows[0];
      const { rows: info } = await pool.query(
        `select g.name as group_name, g.url as group_url, p.content, p.image_urls
         from groups g, posts p where g.id = $1 and p.id = $2`,
        [t.group_id, t.post_id],
      );
      res.json({
        task: {
          id: t.id,
          groupUrl: info[0].group_url,
          groupName: info[0].group_name,
          text: t.content_variant ?? info[0].content,
          imageUrls: info[0].image_urls ?? [],
        },
      });
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }),
);

// --- Extensión: reportar resultado ---
const resultSchema = z.object({ ok: z.boolean(), error: z.string().optional() });

api.post(
  '/tasks/:id/result',
  wrap(async (req, res) => {
    const parsed = resultSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { ok, error } = parsed.data;

    if (ok) {
      await pool.query(
        "update tasks set status = 'done', done_at = now(), error = null where id = $1",
        [req.params.id],
      );
    } else {
      // Hasta 2 intentos; luego se marca como fallida
      const retryAt = new Date(Date.now() + randomBetween(10, 20) * 60_000);
      await pool.query(
        `update tasks set
           status = case when attempts < 2 then 'pending' else 'failed' end,
           scheduled_at = case when attempts < 2 then $2 else scheduled_at end,
           error = $3
         where id = $1`,
        [req.params.id, retryAt, error ?? 'Error desconocido'],
      );
    }
    res.json({ ok: true });
  }),
);

// --- Panel web (archivos estáticos compilados). Va antes de la API para que no pida clave ---
const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');
app.use(express.static(publicDir));

app.use(api);

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

await migrate();
app.listen(Number(PORT), () => console.log(`Servidor en el puerto ${PORT}`));
