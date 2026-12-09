// Reparto de publicaciones en el tiempo, contando los días en la zona horaria del operador.

export type ScheduleOptions = {
  timeZone: string;
  maxPerDay: number;
  minGapMs: number;
  maxGapMs: number;
  /** Hora local a la que empieza el día siguiente cuando se llena el cupo */
  dayStartHour: number;
  random?: () => number;
};

type Parts = { y: number; m: number; d: number; h: number; mi: number; s: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function localParts(date: Date, timeZone: string): Parts {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, f);
  }
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** Lanza un error si la zona horaria no existe. */
export function assertTimeZone(timeZone: string) {
  new Intl.DateTimeFormat('en-US', { timeZone });
}

/** Día local (AAAA-MM-DD) de una fecha. Coincide con to_char(... at time zone tz, 'YYYY-MM-DD'). */
export function localDayKey(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

function offsetMs(utcMs: number, timeZone: string): number {
  const p = localParts(new Date(utcMs), timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000;
}

/** Convierte una hora local de la zona dada a un instante UTC (maneja el cambio de horario). */
export function zonedTimeToUtc(y: number, m: number, d: number, h: number, mi: number, timeZone: string): Date {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offsetMs(guess, timeZone);
  t = guess - offsetMs(t, timeZone);
  return new Date(t);
}

/** Inicio del día local siguiente a `from`, a la hora indicada más 0–30 min aleatorios. */
export function nextDayStart(from: Date, opts: ScheduleOptions): Date {
  const rnd = opts.random ?? Math.random;
  const p = localParts(from, opts.timeZone);
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  return zonedTimeToUtc(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    opts.dayStartHour,
    Math.floor(rnd() * 30),
    opts.timeZone,
  );
}

/**
 * Reparte `count` tareas en el tiempo con huecos aleatorios y un máximo por día local.
 * - `anchor`: última hora ya ocupada (tarea pendiente o última publicación); la primera nueva
 *   tarea queda al menos un hueco aleatorio después, para no solaparse con otras publicaciones.
 * - `usedByDay`: tareas ya contadas en cada día local (pendientes, en curso y publicadas).
 */
export function buildSchedule(
  count: number,
  opts: ScheduleOptions,
  ctx: { now: Date; anchor: Date | null; usedByDay: Record<string, number> },
): Date[] {
  const rnd = opts.random ?? Math.random;
  const between = (min: number, max: number) => min + rnd() * (max - min);
  const used = { ...ctx.usedByDay };

  // Primera espera: la del ritmo, sin pasar de 1–5 min (en «Rápido» queda en 30 s–3 min)
  const firstDelay = between(Math.min(opts.minGapMs, 60_000), Math.min(opts.maxGapMs, 5 * 60_000));
  let cursor = new Date(ctx.now.getTime() + firstDelay);
  if (ctx.anchor) {
    const afterAnchor = ctx.anchor.getTime() + between(opts.minGapMs, opts.maxGapMs);
    if (afterAnchor > cursor.getTime()) cursor = new Date(afterAnchor);
  }

  const times: Date[] = [];
  for (let i = 0; i < count; i++) {
    let key = localDayKey(cursor, opts.timeZone);
    while ((used[key] ?? 0) >= opts.maxPerDay) {
      cursor = nextDayStart(cursor, opts);
      key = localDayKey(cursor, opts.timeZone);
    }
    times.push(new Date(cursor));
    used[key] = (used[key] ?? 0) + 1;
    cursor = new Date(cursor.getTime() + between(opts.minGapMs, opts.maxGapMs));
  }
  return times;
}
