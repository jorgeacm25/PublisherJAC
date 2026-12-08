import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { migrate, pool } from './db.js';
import { assertTimeZone, buildSchedule, type ScheduleOptions } from './schedule.js';

const {
  PORT = '3000',
  API_KEY,
  MAX_PER_DAY = '10',
  MIN_GAP_MIN = '15',
  MAX_GAP_MIN = '40',
  // Zona horaria en la que se cuentan los días del cupo
  TIMEZONE = 'America/Havana',
  // Hora local a la que empieza el día siguiente cuando se llena el cupo
  DAY_START_HOUR = '9',
} = process.env;

if (!API_KEY) throw new Error('Falta API_KEY');
assertTimeZone(TIMEZONE);

const maxPerDay = Number(MAX_PER_DAY);
const minGapMs = Number(MIN_GAP_MIN) * 60_000;
const maxGapMs = Number(MAX_GAP_MIN) * 60_000;
const STALE_RUNNING_MIN = 10;
// Error con el que se marca una tarea que la extensión empezó y nunca confirmó
const STALE_ERROR =
  'La extensión no confirmó el resultado. Revisa en Facebook si se publicó antes de volver a programarla.';

const scheduleOptions: ScheduleOptions = {
  timeZone: TIMEZONE,
  maxPerDay,
  minGapMs,
  maxGapMs,
  dayStartHour: Number(DAY_START_HOUR),
};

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

// Mismo candado que /tasks/next: programar y repartir tareas nunca ocurre a la vez
const SCHEDULER_LOCK = 727001;

api.post(
  '/posts',
  wrap(async (req, res) => {
    const parsed = postSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { content, imageUrls, groupIds, variants } = parsed.data;

    // Orden aleatorio de grupos para no seguir siempre el mismo patrón
    const shuffled = [...groupIds].sort(() => Math.random() - 0.5);

    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1)', [SCHEDULER_LOCK]);

      // Las nuevas tareas van después de las ya programadas y de la última publicación
      const { rows: anchorRows } = await client.query(
        `select greatest(
           (select max(scheduled_at) from tasks where status in ('pending', 'running')),
           (select max(started_at) from tasks)
         ) as anchor`,
      );
      // Tareas que ya ocupan cupo en cada día local
      const { rows: dayRows } = await client.query(
        `select to_char(coalesce(done_at, scheduled_at) at time zone $1, 'YYYY-MM-DD') as day,
                count(*)::int as n
         from tasks
         where status in ('pending', 'running', 'done')
           and coalesce(done_at, scheduled_at) >= now() - interval '2 days'
         group by 1`,
        [TIMEZONE],
      );
      const schedule = buildSchedule(shuffled.length, scheduleOptions, {
        now: new Date(),
        anchor: anchorRows[0].anchor ? new Date(anchorRows[0].anchor) : null,
        usedByDay: Object.fromEntries(dayRows.map((r: { day: string; n: number }) => [r.day, r.n])),
      });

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
      await client.query('select pg_advisory_xact_lock($1)', [SCHEDULER_LOCK]);

      // Tareas atascadas en 'running': la extensión pudo publicar y no llegar a avisar,
      // así que no se reintentan solas (evita publicar dos veces). Quedan como fallidas para revisar.
      await client.query(
        `update tasks set status = 'failed', error = $2
         where status = 'running' and started_at < now() - ($1 || ' minutes')::interval`,
        [STALE_RUNNING_MIN, STALE_ERROR],
      );

      const { rows: running } = await client.query(
        "select 1 from tasks where status = 'running' limit 1",
      );
      // Cupo del día local; las tareas sin confirmar cuentan porque pudieron publicarse
      const { rows: quota } = await client.query(
        `select count(*)::int as n from tasks
         where (status = 'done' or (status = 'failed' and error = $2))
           and coalesce(done_at, started_at) >= date_trunc('day', now() at time zone $1) at time zone $1`,
        [TIMEZONE, STALE_ERROR],
      );
      // Hueco mínimo desde la última vez que se abrió un grupo, aunque haya tareas atrasadas
      // (por ejemplo, si Chrome estuvo cerrado) o sean de publicaciones distintas
      const { rows: recent } = await client.query(
        `select 1 from tasks where started_at > now() - ($1 || ' milliseconds')::interval limit 1`,
        [minGapMs],
      );
      if (running.length || recent.length || quota[0].n >= maxPerDay) {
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
    if (!z.string().uuid().safeParse(req.params.id).success) {
      return res.status(400).json({ error: 'Id de tarea no válido' });
    }

    // Solo se aceptan resultados de tareas en curso. Un éxito tardío también se acepta si la
    // tarea se había marcado como "sin confirmar", porque confirma que sí se publicó.
    let rowCount: number | null;
    if (ok) {
      ({ rowCount } = await pool.query(
        `update tasks set status = 'done', done_at = now(), error = null
         where id = $1 and (status = 'running' or (status = 'failed' and error = $2))`,
        [req.params.id, STALE_ERROR],
      ));
    } else {
      // Hasta 2 intentos; luego se marca como fallida
      const retryAt = new Date(Date.now() + randomBetween(10, 20) * 60_000);
      ({ rowCount } = await pool.query(
        `update tasks set
           status = case when attempts < 2 then 'pending' else 'failed' end,
           scheduled_at = case when attempts < 2 then $2 else scheduled_at end,
           error = $3
         where id = $1 and status = 'running'`,
        [req.params.id, retryAt, error ?? 'Error desconocido'],
      ));
    }
    // 200 en ambos casos para que la extensión no lo trate como un fallo de red
    res.json({ ok: true, applied: (rowCount ?? 0) > 0 });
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
