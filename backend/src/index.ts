import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { migrate, pool } from './db.js';
import { assertTimeZone, buildSchedule, type ScheduleOptions } from './schedule.js';
import { DEFAULT_FB_CONFIG, fbConfigSchema } from './fbconfig.js';

const {
  PORT = '3000',
  API_KEY,
  MAX_PER_DAY = '30',
  // Ritmo «Seguro»: separación aleatoria entre publicaciones (minutos)
  MIN_GAP_MIN = '15',
  MAX_GAP_MIN = '40',
  // Ritmo que usa el panel si no se elige otro: fast | normal | safe
  DEFAULT_PACE = 'fast',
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

// Ritmos que se eligen en el panel al programar cada publicación (esperas en segundos)
const PACES = {
  fast: { label: 'Rápido', minSec: 30, maxSec: 180 },
  normal: { label: 'Normal', minSec: 5 * 60, maxSec: 15 * 60 },
  safe: { label: 'Seguro', minSec: Math.round(minGapMs / 1000), maxSec: Math.round(maxGapMs / 1000) },
} as const;
type Pace = keyof typeof PACES;
const PACE_IDS = Object.keys(PACES) as [Pace, ...Pace[]];
if (!PACE_IDS.includes(DEFAULT_PACE as Pace)) throw new Error(`DEFAULT_PACE debe ser uno de: ${PACE_IDS.join(', ')}`);
const defaultPace = DEFAULT_PACE as Pace;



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

// --- Imágenes ---
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES_PER_POST = 4;

/** Tipo real de la imagen según sus primeros bytes (no se confía en la cabecera). */
function sniffImage(b: Buffer): string | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (b.length > 6 && ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.length > 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp';
  return null;
}

// Subida: el cuerpo es el archivo tal cual (Content-Type: image/...)
api.post(
  '/images',
  express.raw({ type: 'image/*', limit: MAX_IMAGE_BYTES }),
  wrap(async (req, res) => {
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      return res.status(400).json({ error: 'Envía el archivo de imagen en el cuerpo (Content-Type: image/...)' });
    }
    const mime = sniffImage(body);
    if (!mime) return res.status(415).json({ error: 'Formato no admitido: usa JPG, PNG, WEBP o GIF' });
    const { rows } = await pool.query(
      'insert into images (mime, size, data) values ($1, $2, $3) returning id',
      [mime, body.length, body],
    );
    res.status(201).json({ id: rows[0].id, path: `/images/${rows[0].id}`, mime, size: body.length });
  }),
);

// Descarga pública: el id es un UUID imposible de adivinar y la imagen se va a publicar en Facebook.
// Es pública para que el panel pueda mostrarla en <img> (que no envía x-api-key).
app.get(
  '/images/:id',
  wrap(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return res.status(404).end();
    const { rows } = await pool.query('select mime, data from images where id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).end();
    res.set('Content-Type', rows[0].mime);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(rows[0].data);
  }),
);

// --- Configuración que muestra el panel ---
api.get('/config', (_req, res) =>
  res.json({ maxPerDay, maxImagesPerPost: MAX_IMAGES_PER_POST, timeZone: TIMEZONE, defaultPace, paces: PACES }),
);

// --- Grupos ---
api.get(
  '/groups',
  wrap(async (_req, res) => {
    const { rows } = await pool.query('select * from groups order by created_at');
    res.json(rows);
  }),
);

const isUuid = (v: string) => z.string().uuid().safeParse(v).success;

const groupUrl = z
  .string()
  .trim()
  .url()
  .refine((u) => u.includes('facebook.com/groups/'), {
    message: 'La URL debe ser de un grupo de Facebook',
  });

const groupSchema = z.object({
  name: z.string().trim().min(1),
  url: groupUrl,
});

const groupPatchSchema = z
  .object({ name: z.string().trim().min(1).optional(), url: groupUrl.optional(), active: z.boolean().optional() })
  .refine((g) => g.name !== undefined || g.url !== undefined || g.active !== undefined, {
    message: 'Indica name, url o active',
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
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Grupo no encontrado' });
    const parsed = groupPatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { name, url, active } = parsed.data;
    try {
      const { rows } = await pool.query(
        `update groups set name = coalesce($1, name), url = coalesce($2, url), active = coalesce($3, active)
         where id = $4 returning *`,
        [name ?? null, url ?? null, active ?? null, req.params.id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Grupo no encontrado' });
      res.json(rows[0]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        return res.status(409).json({ error: 'Ya hay otro grupo con esa URL' });
      }
      throw e;
    }
  }),
);

// Borrar un grupo borra también sus tareas (historial incluido). No se permite mientras se publica en él.
api.delete(
  '/groups/:id',
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Grupo no encontrado' });
    const { rows: busy } = await pool.query(
      "select 1 from tasks where group_id = $1 and status = 'running' limit 1",
      [req.params.id],
    );
    if (busy.length) return res.status(409).json({ error: 'Se está publicando en este grupo; espera a que termine' });
    const { rowCount } = await pool.query('delete from groups where id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Grupo no encontrado' });
    res.json({ ok: true });
  }),
);

// --- Publicaciones: crea el post y una tarea por grupo con horas escalonadas ---
const postSchema = z.object({
  content: z.string().min(1),
  imageUrls: z.array(z.string().url()).max(MAX_IMAGES_PER_POST).default([]),
  groupIds: z.array(z.string().uuid()).min(1),
  // Texto distinto por grupo (opcional): { [groupId]: 'texto' }
  variants: z.record(z.string()).default({}),
  // Espera aleatoria entre los grupos de esta publicación
  pace: z.enum(PACE_IDS).default(defaultPace),
});

const randomBetween = (min: number, max: number) => min + Math.random() * (max - min);

// Mismo candado que /tasks/next: programar y repartir tareas nunca ocurre a la vez
const SCHEDULER_LOCK = 727001;

type Gaps = { minSec: number; maxSec: number };

/**
 * Calcula las próximas horas libres para `count` tareas con el ritmo dado: después de las ya
 * programadas y de la última publicación, y sin pasar del cupo diario. Llamar dentro de una
 * transacción que tenga el candado SCHEDULER_LOCK.
 */
async function nextSlots(client: PoolClient, count: number, gaps: Gaps): Promise<Date[]> {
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
  const opts: ScheduleOptions = {
    timeZone: TIMEZONE,
    maxPerDay,
    minGapMs: gaps.minSec * 1000,
    maxGapMs: gaps.maxSec * 1000,
    dayStartHour: Number(DAY_START_HOUR),
  };
  return buildSchedule(count, opts, {
    now: new Date(),
    anchor: anchorRows[0].anchor ? new Date(anchorRows[0].anchor) : null,
    usedByDay: Object.fromEntries(dayRows.map((r: { day: string; n: number }) => [r.day, r.n])),
  });
}

api.post(
  '/posts',
  wrap(async (req, res) => {
    const parsed = postSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { content, imageUrls, groupIds, variants, pace } = parsed.data;

    // Orden aleatorio de grupos para no seguir siempre el mismo patrón
    const shuffled = [...groupIds].sort(() => Math.random() - 0.5);

    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1)', [SCHEDULER_LOCK]);

      // Las nuevas tareas van después de las ya programadas y de la última publicación
      const schedule = await nextSlots(client, shuffled.length, PACES[pace]);

      const { rows: postRows } = await client.query(
        `insert into posts (content, image_urls, min_gap_sec, max_gap_sec)
         values ($1, $2, $3, $4) returning *`,
        [content, imageUrls, PACES[pace].minSec, PACES[pace].maxSec],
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
      select t.id, t.post_id, t.group_id, t.status, t.scheduled_at, t.done_at, t.attempts, t.error,
             t.outcome, t.evidence,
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

// --- Panel: cancelar y reintentar ---
type Queryable = { query: (text: string, values?: unknown[]) => Promise<unknown> };

/** Añade una línea al registro de la tarea. Nunca hace fallar la operación principal. */
async function logEvent(
  db: Queryable,
  taskId: string,
  step: string,
  status: 'ok' | 'error' | 'info',
  detail?: string | null,
  at?: string,
) {
  try {
    // Una hora enviada por la extensión solo se acepta si es razonable (última hora, no futura)
    const when = at && Math.abs(Date.now() - Date.parse(at)) < 3_600_000 ? at : null;
    await db.query(
      'insert into task_events (task_id, step, status, detail, at) values ($1, $2, $3, $4, coalesce($5::timestamptz, now()))',
      [taskId, step, status, detail ? detail.slice(0, 1000) : null, when],
    );
  } catch (e) {
    console.error('No se pudo guardar el registro de la tarea', e);
  }
}

// Cancela una tarea pendiente (las que se están publicando no se pueden parar)
api.post(
  '/tasks/:id/cancel',
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Tarea no encontrada' });
    const { rows } = await pool.query(
      `update tasks set status = 'cancelled', error = null
       where id = $1 and status = 'pending' returning id`,
      [req.params.id],
    );
    if (!rows[0]) return res.status(409).json({ error: 'Solo se pueden cancelar tareas pendientes' });
    await logEvent(pool, req.params.id, 'cancel', 'info', 'Cancelada desde el panel');
    res.json({ ok: true });
  }),
);

// Cancela todas las tareas pendientes de una publicación
api.post(
  '/posts/:id/cancel',
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Publicación no encontrada' });
    const { rows } = await pool.query(
      "update tasks set status = 'cancelled', error = null where post_id = $1 and status = 'pending' returning id",
      [req.params.id],
    );
    for (const r of rows) await logEvent(pool, r.id, 'cancel', 'info', 'Cancelada con toda la publicación');
    res.json({ ok: true, cancelled: rows.length });
  }),
);

// Vuelve a programar una tarea fallida o cancelada en el próximo hueco libre, con el ritmo de su publicación
api.post(
  '/tasks/:id/retry',
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Tarea no encontrada' });
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1)', [SCHEDULER_LOCK]);
      const { rows } = await client.query(
        `select t.status, g.active, p.min_gap_sec, p.max_gap_sec
         from tasks t join groups g on g.id = t.group_id join posts p on p.id = t.post_id
         where t.id = $1`,
        [req.params.id],
      );
      const t = rows[0];
      if (!t) {
        await client.query('rollback');
        return res.status(404).json({ error: 'Tarea no encontrada' });
      }
      if (t.status !== 'failed' && t.status !== 'cancelled') {
        await client.query('rollback');
        return res.status(409).json({ error: 'Solo se pueden reintentar tareas fallidas o canceladas' });
      }
      const gaps = t.min_gap_sec ? { minSec: t.min_gap_sec, maxSec: t.max_gap_sec } : PACES.safe;
      const [at] = await nextSlots(client, 1, gaps);
      await client.query(
        `update tasks set status = 'pending', attempts = 0, error = null, done_at = null,
           outcome = null, evidence = null, scheduled_at = $2
         where id = $1`,
        [req.params.id, at],
      );
      await logEvent(client, req.params.id, 'retry', 'info', `Reprogramada para ${at.toISOString()}`);
      await client.query('commit');
      res.json({ ok: true, scheduledAt: at, groupActive: t.active });
    } catch (e) {
      await client.query('rollback').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }),
);

// --- Registro paso a paso ---
const eventSchema = z.object({
  step: z.string().trim().min(1).max(40),
  status: z.enum(['ok', 'error', 'info']),
  detail: z.string().max(1000).optional(),
  at: z.string().datetime().optional(),
});

// La extensión informa de cada paso (abrir el grupo, escribir, adjuntar, publicar, confirmar…)
api.post(
  '/tasks/:id/events',
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Tarea no encontrada' });
    const parsed = eventSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { rows } = await pool.query('select 1 from tasks where id = $1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Tarea no encontrada' });
    await logEvent(pool, req.params.id, parsed.data.step, parsed.data.status, parsed.data.detail, parsed.data.at);
    res.status(201).json({ ok: true });
  }),
);

api.get(
  '/tasks/:id/events',
  wrap(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: 'Tarea no encontrada' });
    const { rows } = await pool.query(
      'select at, step, status, detail from task_events where task_id = $1 order by id',
      [req.params.id],
    );
    res.json(rows);
  }),
);

// --- Textos y selectores de Facebook (editables desde el panel, los descarga la extensión) ---
api.get(
  '/fb-config',
  wrap(async (_req, res) => {
    const { rows } = await pool.query('select config, updated_at from fb_settings where id = 1');
    // Lo guardado se completa con los valores de fábrica por si faltan claves nuevas
    const saved = rows[0] ? fbConfigSchema.partial().safeParse(rows[0].config) : null;
    const config = {
      ...DEFAULT_FB_CONFIG,
      ...(saved?.success ? saved.data : {}),
      selectors: { ...DEFAULT_FB_CONFIG.selectors, ...(saved?.success ? saved.data.selectors : {}) },
    };
    res.json({ config, custom: !!rows[0], updatedAt: rows[0]?.updated_at ?? null, defaults: DEFAULT_FB_CONFIG });
  }),
);

api.put(
  '/fb-config',
  wrap(async (req, res) => {
    const parsed = fbConfigSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    await pool.query(
      `insert into fb_settings (id, config, updated_at) values (1, $1, now())
       on conflict (id) do update set config = $1, updated_at = now()`,
      [JSON.stringify(parsed.data)],
    );
    res.json({ ok: true, config: parsed.data });
  }),
);

// Vuelve a los valores de fábrica
api.delete(
  '/fb-config',
  wrap(async (_req, res) => {
    await pool.query('delete from fb_settings where id = 1');
    res.json({ ok: true, config: DEFAULT_FB_CONFIG });
  }),
);

// --- Extensión: latido para que el panel sepa si está funcionando ---
const heartbeatSchema = z.object({
  version: z.string().max(20).optional(),
  enabled: z.boolean(),
  busy: z.boolean().default(false),
  dryRun: z.boolean().default(false),
});

api.post(
  '/extension/heartbeat',
  wrap(async (req, res) => {
    const parsed = heartbeatSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { version, enabled, busy, dryRun } = parsed.data;
    await pool.query(
      `insert into extension_status (id, last_seen, version, enabled, busy, dry_run) values (1, now(), $1, $2, $3, $4)
       on conflict (id) do update set last_seen = now(), version = $1, enabled = $2, busy = $3, dry_run = $4`,
      [version ?? null, enabled, busy, dryRun],
    );
    res.json({ ok: true });
  }),
);

api.get(
  '/extension/status',
  wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `select last_seen, version, enabled, busy, dry_run,
              extract(epoch from now() - last_seen)::int as seconds_ago
       from extension_status where id = 1`,
    );
    const r = rows[0];
    if (!r) return res.json({ seen: false });
    res.json({
      seen: true,
      lastSeen: r.last_seen,
      secondsAgo: r.seconds_ago,
      // La extensión late cada 30 s; con 90 s de margen se considera activa
      online: r.seconds_ago <= 90,
      version: r.version,
      enabled: r.enabled,
      busy: r.busy,
      dryRun: r.dry_run,
    });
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
      const { rows: stale } = await client.query(
        `update tasks set status = 'failed', error = $2
         where status = 'running' and started_at < now() - ($1 || ' minutes')::interval returning id`,
        [STALE_RUNNING_MIN, STALE_ERROR],
      );
      for (const r of stale) {
        await logEvent(client, r.id, 'stale', 'error', `Sin respuesta de la extensión en ${STALE_RUNNING_MIN} min`);
      }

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
      if (running.length || quota[0].n >= maxPerDay) {
        await client.query('commit');
        return res.json({ task: null });
      }

      // Siguiente tarea vencida y la espera mínima de su publicación
      // (las publicaciones anteriores a los ritmos no la tienen y usan la del ritmo «Seguro»)
      const { rows: next } = await client.query(
        `select t.id, coalesce(p.min_gap_sec, $1)::int as gap_sec
         from tasks t
         join groups g on g.id = t.group_id
         join posts p on p.id = t.post_id
         where t.status = 'pending' and t.scheduled_at <= now() and g.active
         order by t.scheduled_at limit 1`,
        [PACES.safe.minSec],
      );
      // Espera mínima desde la última vez que se abrió un grupo, aunque haya tareas atrasadas
      // (por ejemplo, si Chrome estuvo cerrado) o sean de publicaciones distintas
      const { rows: recent } = next[0]
        ? await client.query(
            `select 1 from tasks where started_at > now() - make_interval(secs => $1) limit 1`,
            [next[0].gap_sec],
          )
        : { rows: [] };
      if (!next[0] || recent.length) {
        await client.query('commit');
        return res.json({ task: null });
      }

      const { rows } = await client.query(
        `update tasks set status = 'running', attempts = attempts + 1, started_at = now()
         where id = $1
         returning id, group_id, post_id, content_variant, attempts`,
        [next[0].id],
      );
      if (rows[0]) await logEvent(client, rows[0].id, 'picked', 'info', `Intento ${rows[0].attempts}`);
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
const resultSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  // Lo que comprobó la extensión tras pulsar «Publicar»
  // dry_run = modo prueba: todo listo pero sin pulsar «Publicar»
  outcome: z.enum(['published', 'pending_approval', 'unverified', 'dry_run']).optional(),
  evidence: z.string().max(500).optional(),
});

const OUTCOME_TEXT = {
  published: 'Facebook confirmó la publicación',
  pending_approval: 'Pendiente de aprobación del administrador',
  unverified: 'Publicada, sin aviso de Facebook que lo confirme',
  dry_run: 'Modo prueba: todo listo, no se publicó',
} as const;

api.post(
  '/tasks/:id/result',
  wrap(async (req, res) => {
    const parsed = resultSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { ok, error, outcome, evidence } = parsed.data;
    if (!z.string().uuid().safeParse(req.params.id).success) {
      return res.status(400).json({ error: 'Id de tarea no válido' });
    }

    // Solo se aceptan resultados de tareas en curso. Un éxito tardío también se acepta si la
    // tarea se había marcado como "sin confirmar", porque confirma que sí se publicó.
    let rowCount: number | null;
    if (ok && outcome === 'dry_run') {
      // No se publicó: queda cancelada (no cuenta para el cupo) y se puede «Reintentar» para publicarla de verdad
      ({ rowCount } = await pool.query(
        `update tasks set status = 'cancelled', done_at = now(), error = null, outcome = 'dry_run', evidence = null
         where id = $1 and status = 'running'`,
        [req.params.id],
      ));
      if (rowCount) await logEvent(pool, req.params.id, 'result', 'ok', OUTCOME_TEXT.dry_run);
    } else if (ok) {
      ({ rowCount } = await pool.query(
        `update tasks set status = 'done', done_at = now(), error = null, outcome = $3, evidence = $4
         where id = $1 and (status = 'running' or (status = 'failed' and error = $2))`,
        [req.params.id, STALE_ERROR, outcome ?? 'unverified', evidence ?? null],
      ));
      if (rowCount) {
        const o = outcome ?? 'unverified';
        await logEvent(pool, req.params.id, 'result', o === 'unverified' ? 'info' : 'ok', OUTCOME_TEXT[o] + (evidence ? `: «${evidence}»` : ''));
      }
    } else {
      // Hasta 2 intentos; luego se marca como fallida
      const retryAt = new Date(Date.now() + randomBetween(10, 20) * 60_000);
      ({ rowCount } = await pool.query(
        `update tasks set
           status = case when attempts < 2 then 'pending' else 'failed' end,
           scheduled_at = case when attempts < 2 then $2 else scheduled_at end,
           error = $3
         where id = $1 and status = 'running'
         returning status`,
        [req.params.id, retryAt, error ?? 'Error desconocido'],
      ));
      if (rowCount) {
        await logEvent(pool, req.params.id, 'result', 'error', error ?? 'Error desconocido');
      }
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

app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  // Errores al leer el cuerpo (demasiado grande, JSON mal formado): son del cliente, no del servidor
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: `El archivo supera el máximo de ${MAX_IMAGE_BYTES / 1024 / 1024} MB` });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Cuerpo de la petición no válido' });
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

await migrate();
app.listen(Number(PORT), () => console.log(`Servidor en el puerto ${PORT}`));
