import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  createApi,
  loadConfig,
  saveConfig,
  type Config,
  type Group,
  type AppConfig,
  type ExtensionStatus,
  type FbConfig,
  type FbConfigResponse,
  type TaskEvent,
  type Pace,
  type PaceInfo,
  type Task,
  type UploadedImage,
} from './api';

type Tab = 'publicar' | 'grupos' | 'estado' | 'conexion';

const APP_VERSION = 'v0.1.0';
const OPERATOR_NAME = 'Jorge Ariel';
const REFRESH_MS = 30_000;
// Valores por defecto hasta que llega /config del backend (o si el backend es anterior)
const FALLBACK_CONFIG: AppConfig = {
  maxPerDay: 30,
  maxImagesPerPost: 4,
  timeZone: 'America/Havana',
  defaultPace: 'fast',
  paces: {
    fast: { label: 'Rápido', minSec: 30, maxSec: 180 },
    normal: { label: 'Normal', minSec: 300, maxSec: 900 },
    safe: { label: 'Seguro', minSec: 900, maxSec: 2400 },
  },
};

/** Evita que una respuesta inesperada de /config deje el panel en blanco. */
function validConfig(c: unknown): c is AppConfig {
  const x = c as Partial<AppConfig> | null;
  return (
    !!x &&
    typeof x.maxPerDay === 'number' &&
    !!x.paces &&
    typeof x.defaultPace === 'string' &&
    !!x.paces[x.defaultPace] &&
    Object.values(x.paces).every((p) => typeof p?.minSec === 'number' && typeof p?.maxSec === 'number')
  );
}

const fmtSecs =(s: number) => (s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 360) / 10} h`);
const paceRange = (p: PaceInfo) => `${fmtSecs(p.minSec)}–${fmtSecs(p.maxSec)}`;

/** Duración aproximada de una tanda: esperas medias entre grupos + ~1 min por publicación. */
function estimateTotal(count: number, p: PaceInfo) {
  if (count === 0) return '';
  const secs = (count - 1) * ((p.minSec + p.maxSec) / 2) + count * 60;
  return fmtSecs(Math.max(60, Math.round(secs)));
}
const DRAFT_KEY = 'fb-publisher-draft';
// Deben coincidir con el backend (MAX_IMAGES_PER_POST y MAX_IMAGE_BYTES)
const MAX_IMAGES = 4;
const MAX_IMAGE_MB = 5;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const EMOJIS = ['😀', '😍', '🔥', '✅', '⭐', '🎉', '📦', '🚚', '🛵', '💰', '📍', '📞', '👉', '🙌', '💯', '🇨🇺'];

const STATUS_LABEL: Record<Task['status'], string> = {
  pending: 'Pendiente',
  running: 'Publicando',
  done: 'Publicada',
  failed: 'Falló',
  cancelled: 'Cancelada',
};

const STEP_LABEL: Record<string, string> = {
  picked: 'Entregada a la extensión',
  fb_config: 'Textos de Facebook',
  download_images: 'Descargar imágenes',
  open_group: 'Abrir el grupo',
  page: 'Script de la página',
  open_composer: 'Abrir la ventana de publicar',
  type_text: 'Escribir el texto',
  attach_images: 'Adjuntar imágenes',
  click_post: 'Pulsar «Publicar»',
  confirm: 'Aviso de Facebook',
  result: 'Resultado',
  stale: 'Sin respuesta',
  cancel: 'Cancelada',
  retry: 'Reintentada',
};

/** "hace 40 s", "hace 5 min", "hace 2 h", "hace 3 días" */
function ago(seconds: number) {
  if (seconds < 60) return `hace ${Math.max(0, seconds)} s`;
  if (seconds < 3600) return `hace ${Math.round(seconds / 60)} min`;
  if (seconds < 86400) return `hace ${Math.round(seconds / 3600)} h`;
  const d = Math.round(seconds / 86400);
  return `hace ${d} día${d === 1 ? '' : 's'}`;
}

// Error con el que el backend marca las tareas que la extensión empezó y no confirmó
const isUnconfirmed = (t: Task) => t.status === 'failed' && !!t.error?.includes('no confirmó');

/** Estado combinado servidor + extensión para la barra superior. */
function connectionState(
  configured: boolean,
  error: string,
  online: boolean,
  ext: ExtensionStatus | null,
): { label: string; tone: 'ok' | 'warn' | 'err' | 'idle'; title: string } {
  if (!configured) return { label: 'Sin configurar', tone: 'idle', title: 'Pon la URL y la clave en Conexión' };
  if (error) return { label: 'Servidor: error', tone: 'err', title: error };
  if (!online) return { label: 'Conectando…', tone: 'idle', title: '' };
  if (!ext) return { label: 'Servidor: en línea', tone: 'ok', title: '' };
  if (!ext.seen)
    return {
      label: 'En línea · Extensión sin conectar',
      tone: 'err',
      title: 'La extensión del navegador (Chrome o Edge) nunca se ha conectado. Revisa su URL y su clave en sus opciones.',
    };
  const detail = `Extensión ${ext.version ? 'v' + ext.version + ' · ' : ''}última señal ${ago(ext.secondsAgo)}`;
  if (!ext.online)
    return {
      label: `En línea · Extensión sin señal ${ago(ext.secondsAgo)}`,
      tone: 'err',
      title: detail + '. ¿Está el ordenador encendido con el navegador abierto?',
    };
  if (!ext.enabled)
    return { label: 'En línea · Extensión pausada', tone: 'warn', title: detail + '. Actívala en sus opciones.' };
  if (ext.dryRun)
    return {
      label: `En línea · Extensión en modo prueba${ext.busy ? ' (probando)' : ''}`,
      tone: 'warn',
      title: detail + '. Ensaya cada tarea sin pulsar «Publicar». Desactívalo en las opciones de la extensión para publicar de verdad.',
    };
  if (ext.busy) return { label: 'En línea · Extensión publicando', tone: 'ok', title: detail };
  return { label: 'En línea · Extensión activa', tone: 'ok', title: detail };
}

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' }) : '—';

const hhmm = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }) : '--:--';

const shortId = (id: string) => `#${id.replace(/-/g, '').slice(0, 6)}`;

const isToday = (iso: string | null) => {
  if (!iso) return false;
  const d = new Date(iso);
  const n = new Date();
  return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
};

function relative(iso: string) {
  const mins = Math.round((new Date(iso).getTime() - Date.now()) / 60_000);
  if (mins <= 0) return 'en breve';
  if (mins < 60) return `en ${mins} min`;
  if (isToday(iso)) return `en ${Math.floor(mins / 60)} h ${mins % 60} min`;
  return fmt(iso);
}

function describe(t: Task) {
  switch (t.status) {
    case 'done':
      if (t.outcome === 'pending_approval') return `Enviada a las ${hhmm(t.done_at)} · pendiente de aprobación del admin`;
      if (t.outcome === 'published') return `Publicada a las ${hhmm(t.done_at)} · confirmada por Facebook`;
      return `Publicada a las ${hhmm(t.done_at)} · sin aviso de Facebook`;
    case 'running':
      return 'Publicando en Facebook…';
    case 'pending':
      return `Programada ${relative(t.scheduled_at)}`;
    case 'failed':
      return t.error ?? `Falló tras ${t.attempts} intento(s)`;
    case 'cancelled':
      if (t.outcome === 'dry_run') return `Prueba superada a las ${hhmm(t.done_at)}: todo listo, no se publicó`;
      return 'Cancelada desde el panel';
  }
}

/* ---------- Iconos (SVG en línea, sin dependencias) ---------- */
const Icon = {
  send: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M22 2 11 13" />
      <path d="M22 2 15 22l-4-9-9-4 20-7Z" />
    </svg>
  ),
  users: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  ),
  clock: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  ),
  search: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  ),
  chevron: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  ),
  smile: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" />
    </svg>
  ),
  image: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
    </svg>
  ),
  close: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  ),
  edit: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  ),
  trash: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
    </svg>
  ),
  refresh: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  ),
};

export default function App() {
  const [config, setConfig] = useState<Config>(loadConfig);
  const configured = Boolean(config.backendUrl && config.apiKey);
  const [tab, setTab] = useState<Tab>(configured ? 'publicar' : 'conexion');
  const api = useMemo(() => createApi(config), [config]);

  const [groups, setGroups] = useState<Group[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState('');
  const [lastRefresh, setLastRefresh] = useState<number | null>(null);
  const [appConfig, setAppConfig] = useState<AppConfig>(FALLBACK_CONFIG);
  const [ext, setExt] = useState<ExtensionStatus | null>(null);
  const [notice, setNotice] = useState('');

  const refreshGroups = useCallback(async () => {
    try {
      setGroups(await api.groups());
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  const refreshTasks = useCallback(async () => {
    try {
      setTasks(await api.tasks());
      setLastRefresh(Date.now());
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
    // Un backend anterior no tiene este endpoint: entonces no se muestra el estado de la extensión
    api
      .extensionStatus()
      .then((s) => setExt(s && typeof s.seen === 'boolean' ? s : null))
      .catch(() => setExt(null));
  }, [api]);

  /** Ejecuta una acción de la cola, muestra el resultado y refresca. */
  const runAction = useCallback(
    async (fn: () => Promise<string | void>) => {
      setNotice('');
      try {
        const done = await fn();
        if (done) setNotice(done);
        await refreshTasks();
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [refreshTasks],
  );

  const taskActions: TaskActions = {
    cancel: (t) =>
      runAction(async () => {
        await api.cancelTask(t.id);
        return `Cancelada la tarea de «${t.groups?.name ?? 'grupo'}»`;
      }),
    retry: (t) => {
      if (
        isUnconfirmed(t) &&
        !window.confirm(
          'La extensión no confirmó esta publicación: puede que sí saliera. Revisa el grupo en Facebook antes de reintentar.\n\n¿Reintentar igualmente?',
        )
      )
        return;
      return runAction(async () => {
        const r = await api.retryTask(t.id);
        return (
          `Reprogramada para las ${hhmm(r.scheduledAt)}` +
          (r.groupActive ? '' : '. Ojo: el grupo está desactivado y no saldrá hasta que lo actives')
        );
      });
    },
    cancelPost: (t) => {
      const n = tasks.filter((x) => x.post_id === t.post_id && x.status === 'pending').length;
      if (!window.confirm(`¿Cancelar las ${n} tareas pendientes de esta publicación?`)) return;
      return runAction(async () => {
        const r = await api.cancelPost(t.post_id);
        return `Canceladas ${r.cancelled} tareas de la publicación`;
      });
    },
  };

  useEffect(() => {
    if (!configured) return;
    refreshGroups();
    refreshTasks();
    api
      .config()
      .then((c) => setAppConfig(validConfig(c) ? c : FALLBACK_CONFIG))
      .catch(() => setAppConfig(FALLBACK_CONFIG));
    const id = setInterval(refreshTasks, REFRESH_MS);
    return () => clearInterval(id);
  }, [configured, refreshGroups, refreshTasks]);

  const online = configured && !error && lastRefresh !== null;
  const conn = connectionState(configured, error, online, ext);
  const maskedKey = config.apiKey ? `••••••${config.apiKey.slice(-2)}` : 'sin clave';

  const tabs: [Tab, string, ReactNode][] = [
    ['publicar', 'Publicar', Icon.send],
    ['grupos', `Grupos (${groups.length})`, Icon.users],
    ['estado', 'Estado', Icon.clock],
    ['conexion', 'Conexión', <span className={`dot ${online ? 'ok' : error ? 'err' : ''}`} aria-hidden="true" />],
  ];

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <img className="brand-mark" src="/logo-mark.png" alt="" width="34" height="34" />
          <div>
            <div className="brand-name">FB Publisher</div>
            <div className="brand-sub">
              {APP_VERSION} · {online ? 'Conectado' : configured ? 'Sin respuesta' : 'Sin conectar'}
            </div>
          </div>
        </div>

        <nav className="tabs" aria-label="Secciones">
          {tabs.map(([id, label, icon]) => (
            <button
              key={id}
              className={`tab ${tab === id ? 'active' : ''}`}
              aria-current={tab === id ? 'page' : undefined}
              onClick={() => setTab(id)}
            >
              <span className="tab-icon">{icon}</span>
              {label}
            </button>
          ))}
        </nav>

        <div className="topbar-meta">
          <span className="pill mono" title="Clave de API guardada en este navegador">
            Clave: {maskedKey}
          </span>
          <span className={`pill status ${conn.tone}`} title={conn.title}>
            {conn.label}
          </span>
          <span className="operator">{OPERATOR_NAME}</span>
        </div>
      </header>

      <main className="content">
        {error && (
          <div className="alert" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div className="notice" role="status">
            {notice}
            <button className="btn-link" onClick={() => setNotice('')}>
              Cerrar
            </button>
          </div>
        )}

        {tab === 'publicar' && (
          <div className="layout-2col">
            <Compose
              groups={groups.filter((g) => g.active)}
              disabled={!configured}
              config={appConfig}
              uploadImage={api.uploadImage}
              onCreate={async (content, ids, variants, imageUrls, pace) => {
                await api.createPost(content, ids, variants, imageUrls, pace);
                await refreshTasks();
                setTab('estado');
              }}
            />
            <Queue
              tasks={tasks}
              ext={ext}
              actions={taskActions}
              maxPerDay={appConfig.maxPerDay}
              lastRefresh={lastRefresh}
              onRefresh={refreshTasks}
              onSeeAll={() => setTab('estado')}
            />
          </div>
        )}

        {tab === 'grupos' && (
          <Groups
            groups={groups}
            onAdd={async (name, url) => {
              await api.addGroup(name, url);
              await refreshGroups();
            }}
            tasks={tasks}
            onToggle={async (id, active) => {
              await api.setGroupActive(id, active);
              await refreshGroups();
            }}
            onUpdate={async (id, changes) => {
              await api.updateGroup(id, changes);
              await refreshGroups();
            }}
            onDelete={async (id) => {
              await api.deleteGroup(id);
              await Promise.all([refreshGroups(), refreshTasks()]);
            }}
          />
        )}

        {tab === 'estado' && (
          <Status tasks={tasks} actions={taskActions} onRefresh={refreshTasks} loadEvents={api.taskEvents} />
        )}

        {tab === 'conexion' && (
          <div className="stack">
            <Connection
              config={config}
              onSave={(c) => {
                saveConfig(c);
                setConfig(c);
                setTab('publicar');
              }}
            />
            {configured && (
              <FbTexts load={api.fbConfig} save={api.saveFbConfig} reset={api.resetFbConfig} />
            )}
          </div>
        )}
      </main>
    </div>
  );
}

/* ---------- Compositor ---------- */

type Draft = { content: string; selected: string[]; variants: Record<string, string>; images?: string[] };

type Attachment = {
  key: string;
  name: string;
  preview: string;
  status: 'uploading' | 'ready' | 'error';
  url?: string;
  error?: string;
};

function loadDraft(): Draft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    return raw ? (JSON.parse(raw) as Draft) : null;
  } catch {
    return null;
  }
}

function Compose(props: {
  groups: Group[];
  disabled: boolean;
  config: AppConfig;
  uploadImage: (file: File) => Promise<UploadedImage>;
  onCreate: (
    content: string,
    groupIds: string[],
    variants: Record<string, string>,
    imageUrls: string[],
    pace: Pace,
  ) => Promise<void>;
}) {
  const draft = useMemo(loadDraft, []);
  const [content, setContent] = useState(draft?.content ?? '');
  const [selected, setSelected] = useState<Set<string>>(new Set(draft?.selected ?? []));
  const [variants, setVariants] = useState<Record<string, string>>(draft?.variants ?? {});
  const [showVariants, setShowVariants] = useState(false);
  const [showEmoji, setShowEmoji] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [note, setNote] = useState('');
  const textRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // null = el ritmo por defecto del backend (llega con /config)
  const [paceChoice, setPaceChoice] = useState<Pace | null>(null);
  const pace = paceChoice ?? props.config.defaultPace;
  const paceInfo = props.config.paces[pace];
  const { maxPerDay } = props.config;
  const [dragging, setDragging] = useState(false);
  const [images, setImages] = useState<Attachment[]>(() =>
    (draft?.images ?? []).slice(0, MAX_IMAGES).map((url, i) => ({
      key: `draft-${i}-${url}`,
      name: `Imagen ${i + 1}`,
      preview: url,
      status: 'ready',
      url,
    })),
  );

  const uploading = images.some((i) => i.status === 'uploading');
  const failedImages = images.some((i) => i.status === 'error');
  const readyUrls = images.filter((i) => i.status === 'ready' && i.url).map((i) => i.url!);

  function addFiles(list: FileList | File[]) {
    setMsg('');
    const files = [...list];
    const room = MAX_IMAGES - images.length;
    if (room <= 0) {
      setMsg(`Máximo ${MAX_IMAGES} imágenes por publicación`);
      return;
    }
    if (files.length > room) setMsg(`Solo se añadieron ${room}: el máximo es ${MAX_IMAGES} imágenes`);
    for (const file of files.slice(0, room)) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const base: Attachment = { key, name: file.name, preview: URL.createObjectURL(file), status: 'uploading' };
      let problem = '';
      if (!IMAGE_TYPES.includes(file.type)) problem = 'Formato no admitido (usa JPG, PNG, WEBP o GIF)';
      else if (file.size > MAX_IMAGE_MB * 1024 * 1024) problem = `Supera ${MAX_IMAGE_MB} MB`;
      if (problem) {
        setImages((prev) => [...prev, { ...base, status: 'error', error: problem }]);
        continue;
      }
      setImages((prev) => [...prev, base]);
      props
        .uploadImage(file)
        .then((img) =>
          setImages((prev) => prev.map((a) => (a.key === key ? { ...a, status: 'ready', url: img.url } : a))),
        )
        .catch((e: Error) =>
          setImages((prev) => prev.map((a) => (a.key === key ? { ...a, status: 'error', error: e.message.replace(/^Error \d+: /, '') } : a))),
        );
    }
  }

  function removeImage(key: string) {
    setImages((prev) => {
      const gone = prev.find((a) => a.key === key);
      if (gone?.preview.startsWith('blob:')) URL.revokeObjectURL(gone.preview);
      return prev.filter((a) => a.key !== key);
    });
  }

  // Ignora selecciones del borrador de grupos que ya no están activos
  const validSelected = useMemo(
    () => new Set([...selected].filter((id) => props.groups.some((g) => g.id === id))),
    [selected, props.groups],
  );

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allSelected = props.groups.length > 0 && validSelected.size === props.groups.length;
  const filtered = props.groups.filter((g) => g.name.toLowerCase().includes(query.trim().toLowerCase()));
  const selectedGroups = props.groups.filter((g) => validSelected.has(g.id));
  const variantCount = selectedGroups.filter((g) => variants[g.id]?.trim()).length;

  function insertEmoji(emoji: string) {
    const el = textRef.current;
    const start = el?.selectionStart ?? content.length;
    const end = el?.selectionEnd ?? content.length;
    setContent(content.slice(0, start) + emoji + content.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + emoji.length, start + emoji.length);
    });
  }

  function saveDraft() {
    try {
      const d: Draft = { content, selected: [...validSelected], variants, images: readyUrls };
      localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
      setNote('Borrador guardado en este navegador');
    } catch {
      setNote('No se pudo guardar el borrador');
    }
  }

  async function submit() {
    setBusy(true);
    setMsg('');
    setNote('');
    try {
      const ids = [...validSelected];
      const used: Record<string, string> = {};
      for (const id of ids) if (variants[id]?.trim()) used[id] = variants[id];
      await props.onCreate(content, ids, used, readyUrls, pace);
      setContent('');
      setSelected(new Set());
      setVariants({});
      for (const a of images) if (a.preview.startsWith('blob:')) URL.revokeObjectURL(a.preview);
      setImages([]);
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        /* ignorar */
      }
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const canSubmit =
    !busy && !uploading && !failedImages && !props.disabled && content.trim() !== '' && validSelected.size > 0;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>Crear publicación</h2>
          <p className="sub">Programa una publicación en los grupos seleccionados con intervalos aleatorios</p>
        </div>
      </div>

      <div className="card-body">
        <div
          className={`composer ${dragging ? 'dragging' : ''}`}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            setDragging(false);
            addFiles(e.dataTransfer.files);
          }}
        >
          <textarea
            id="content"
            ref={textRef}
            rows={6}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Escribe aquí el texto que se publicará en los grupos…"
            aria-label="Texto de la publicación"
          />
          <div className="composer-bar">
            <span className="mono muted">{content.length} caracteres</span>
            <div className="composer-actions">
              <input
                ref={fileRef}
                type="file"
                accept={IMAGE_TYPES.join(',')}
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn-chip"
                disabled={images.length >= MAX_IMAGES}
                onClick={() => fileRef.current?.click()}
              >
                <span className="ico img">{Icon.image}</span>
                Añadir imágenes
              </button>
              <div className="popover-wrap">
                <button
                  type="button"
                  className="btn-chip"
                  aria-expanded={showEmoji}
                  onClick={() => setShowEmoji((v) => !v)}
                >
                  <span className="ico">{Icon.smile}</span>
                  Insertar emoji
                </button>
                {showEmoji && (
                  <div className="popover emoji-grid" role="menu">
                    {EMOJIS.map((e) => (
                      <button
                        key={e}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          insertEmoji(e);
                          setShowEmoji(false);
                        }}
                      >
                        {e}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {images.length > 0 && (
          <div className="attachments">
            <ul className="thumbs">
              {images.map((a) => (
                <li key={a.key} className={`thumb ${a.status}`} title={a.error ?? a.name}>
                  {a.status !== 'error' && <img src={a.preview} alt={a.name} />}
                  {a.status === 'uploading' && <span className="thumb-state">Subiendo…</span>}
                  {a.status === 'error' && <span className="thumb-state">{a.error}</span>}
                  <button
                    type="button"
                    className="thumb-remove"
                    aria-label={`Quitar ${a.name}`}
                    onClick={() => removeImage(a.key)}
                  >
                    {Icon.close}
                  </button>
                </li>
              ))}
            </ul>
            <p className="muted small">
              Imágenes adjuntas ({images.length} / {MAX_IMAGES})
              {uploading && ' · subiendo…'}
              {failedImages && ' · quita las que tienen error para poder programar'}
            </p>
          </div>
        )}

        <div className="section-head">
          <h3>
            Publicar en grupos{' '}
            <span className="muted">
              ({validSelected.size} de {props.groups.length} seleccionados)
            </span>
          </h3>
          <div className="section-tools">
            <label className="search">
              <span className="ico">{Icon.search}</span>
              <input
                type="search"
                placeholder="Buscar grupos…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="Buscar grupos"
              />
            </label>
            <button
              type="button"
              className="btn-link"
              disabled={props.groups.length === 0}
              onClick={() => setSelected(allSelected ? new Set() : new Set(props.groups.map((g) => g.id)))}
            >
              {allSelected ? 'Quitar todos' : 'Seleccionar todos'}
            </button>
          </div>
        </div>

        {props.groups.length === 0 ? (
          <p className="empty">Primero añade grupos en la pestaña Grupos.</p>
        ) : filtered.length === 0 ? (
          <p className="empty">Ningún grupo coincide con «{query}».</p>
        ) : (
          <ul className="group-grid">
            {filtered.map((g) => (
              <li key={g.id}>
                <label className={`group-option ${validSelected.has(g.id) ? 'on' : ''}`}>
                  <input type="checkbox" checked={validSelected.has(g.id)} onChange={() => toggle(g.id)} />
                  <span className="truncate">{g.name}</span>
                </label>
              </li>
            ))}
          </ul>
        )}

        <div className="pace">
          <div className="pace-head">
            <h3>Ritmo de publicación</h3>
            <span className="muted small">Espera aleatoria entre un grupo y el siguiente; salen de una en una</span>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Ritmo de publicación">
            {(Object.keys(props.config.paces) as Pace[]).map((id) => {
              const p = props.config.paces[id];
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={pace === id}
                  className={`seg ${pace === id ? 'on' : ''}`}
                  onClick={() => setPaceChoice(id)}
                >
                  <strong>{p.label}</strong>
                  <span className="mono">{paceRange(p)}</span>
                </button>
              );
            })}
          </div>
          {pace === 'fast' && validSelected.size > 5 && (
            <p className="pace-warn small">
              Publicar el mismo texto en muchos grupos tan seguido es lo que Facebook suele marcar como spam. Usa
              variantes por grupo o un ritmo más lento si la cuenta es importante.
            </p>
          )}
        </div>

        <div className={`panel ${showVariants ? 'open' : ''}`}>
          <button
            type="button"
            className="panel-head"
            aria-expanded={showVariants}
            onClick={() => setShowVariants((v) => !v)}
          >
            <span className="ico accent">{Icon.send}</span>
            <span className="panel-title">Variantes por grupo</span>
            <span className="panel-meta">
              {variantCount > 0 ? `${variantCount} variante(s)` : 'Texto original'}
            </span>
            <span className="ico chevron">{Icon.chevron}</span>
          </button>
          <div className="panel-body">
            <p className="muted small">
              Cambiar el texto por grupo es recomendable para evitar bloqueos. Con el ritmo {paceInfo.label}, cada
              grupo espera entre {paceRange(paceInfo)} tras el anterior, con un máximo de {maxPerDay} al día.
            </p>
            {showVariants &&
              (selectedGroups.length === 0 ? (
                <p className="empty">Selecciona grupos para escribir variantes.</p>
              ) : (
                <ul className="variant-list">
                  {selectedGroups.map((g, i) => (
                    <li key={g.id}>
                      <div className="variant-label">
                        <span className="mono muted">Grupo {i + 1}</span>
                        <strong className="truncate">{g.name}</strong>
                        <span className={`tag ${variants[g.id]?.trim() ? 'accent' : ''}`}>
                          {variants[g.id]?.trim() ? 'Variante propia' : 'Texto original'}
                        </span>
                      </div>
                      <textarea
                        rows={3}
                        value={variants[g.id] ?? ''}
                        onChange={(e) => setVariants({ ...variants, [g.id]: e.target.value })}
                        placeholder="Texto distinto para este grupo (opcional)"
                      />
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        </div>

        {msg && <div className="alert">{msg}</div>}
      </div>

      <div className="card-foot">
        <div className="btn-row">
          <button className="btn btn-primary" disabled={!canSubmit} onClick={submit}>
            {busy ? 'Programando…' : `Programar en ${validSelected.size} grupo(s)`}
          </button>
          <button className="btn btn-secondary" type="button" disabled={!content.trim()} onClick={saveDraft}>
            Guardar borrador
          </button>
        </div>
        <p className="foot-note">
          {note ||
            `${validSelected.size} tarea(s), una a una con esperas aleatorias de ${paceRange(paceInfo)}` +
              (validSelected.size ? ` · aprox. ${estimateTotal(Math.min(validSelected.size, maxPerDay), paceInfo)} en total` : '') +
              (validSelected.size > maxPerDay ? `; pasadas ${maxPerDay} siguen mañana` : '') +
              '. El navegador (Chrome o Edge) debe seguir abierto con la extensión.'}
        </p>
      </div>
    </section>
  );
}

/* ---------- Cola y actividad ---------- */

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

type TaskActions = {
  cancel: (t: Task) => void | Promise<void>;
  retry: (t: Task) => void | Promise<void>;
  cancelPost: (t: Task) => void | Promise<void>;
};

/** Botones de cada tarea: cancelar las pendientes y reintentar las fallidas o canceladas. */
function TaskActionsBar({ t, actions, all }: { t: Task; actions: TaskActions; all?: Task[] }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: (t: Task) => void | Promise<void>) => {
    setBusy(true);
    try {
      await fn(t);
    } finally {
      setBusy(false);
    }
  };
  const siblings = all ? all.filter((x) => x.post_id === t.post_id && x.status === 'pending').length : 0;
  if (t.status === 'pending')
    return (
      <div className="task-actions">
        <button className="btn-mini" disabled={busy} onClick={() => run(actions.cancel)}>
          Cancelar
        </button>
        {siblings > 1 && (
          <button className="btn-mini" disabled={busy} onClick={() => run(actions.cancelPost)}>
            Cancelar publicación ({siblings})
          </button>
        )}
      </div>
    );
  if (t.status === 'failed' || t.status === 'cancelled')
    return (
      <div className="task-actions">
        <button className="btn-mini accent" disabled={busy} onClick={() => run(actions.retry)}>
          Reintentar
        </button>
      </div>
    );
  return null;
}

function TaskRow({ t, actions }: { t: Task; actions: TaskActions }) {
  const time = t.status === 'done' ? t.done_at : t.scheduled_at;
  return (
    <li className={`task ${t.status}`}>
      <div className="task-main">
        <div className="task-title">
          <span className="mono">
            {shortId(t.id)} · {hhmm(time)}
          </span>
          <span className="sep">·</span>
          <span className="truncate">{t.groups?.name ?? 'Grupo eliminado'}</span>
        </div>
        <div className={`task-desc ${t.status === 'failed' ? 'err' : ''}`}>{describe(t)}</div>
        <TaskActionsBar t={t} actions={actions} />
      </div>
      <StatusBadge status={t.status} outcome={t.outcome} />
    </li>
  );
}

function StatusBadge({ status, outcome }: { status: Task['status']; outcome?: Task['outcome'] }) {
  if (status === 'cancelled' && outcome === 'dry_run')
    return (
      <span className="badge test" title="Modo prueba: todo funcionó y no se publicó">
        Prueba OK
      </span>
    );
  if (status === 'done' && outcome === 'pending_approval')
    return (
      <span className="badge review" title="Facebook la dejó pendiente de aprobación del administrador">
        En revisión
      </span>
    );
  return (
    <span className={`badge ${status}`}>
      {status === 'running' && <span className="pulse" aria-hidden="true" />}
      {STATUS_LABEL[status]}
    </span>
  );
}

/** Registro paso a paso de una tarea (se carga al desplegarlo). */
function TaskLog({ taskId, load }: { taskId: string; load: (id: string) => Promise<TaskEvent[]> }) {
  const [events, setEvents] = useState<TaskEvent[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    load(taskId)
      .then((e) => alive && setEvents(e))
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [taskId, load]);

  if (error) return <div className="task-log err small">No se pudo cargar el registro: {error}</div>;
  if (!events) return <div className="task-log muted small">Cargando registro…</div>;
  if (events.length === 0) return <div className="task-log muted small">Sin registro todavía.</div>;
  return (
    <ol className="task-log">
      {events.map((e, i) => (
        <li key={i} className={e.status}>
          <span className="log-time mono">{new Date(e.at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
          <span className="log-dot" aria-hidden="true" />
          <span className="log-body">
            <strong>{STEP_LABEL[e.step] ?? e.step}</strong>
            {e.detail && <span className="log-detail">{e.detail}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Queue(props: {
  tasks: Task[];
  ext: ExtensionStatus | null;
  actions: TaskActions;
  maxPerDay: number;
  lastRefresh: number | null;
  onRefresh: () => void;
  onSeeAll: () => void;
}) {
  const MAX_PER_DAY = props.maxPerDay;
  const now = useNow();
  const active = props.tasks
    .filter((t) => t.status === 'pending' || t.status === 'running')
    .sort((a, b) => a.scheduled_at.localeCompare(b.scheduled_at));
  const recent = props.tasks
    .filter((t) => t.status === 'done' || t.status === 'failed' || t.outcome === 'dry_run')
    .sort((a, b) => (b.done_at ?? b.scheduled_at).localeCompare(a.done_at ?? a.scheduled_at))
    .slice(0, 3)
    .reverse();
  const list = [...recent, ...active].slice(0, 8);

  const today = props.tasks.filter((t) => isToday(t.status === 'done' ? t.done_at : t.scheduled_at));
  const c = { done: 0, running: 0, pending: 0, failed: 0, cancelled: 0 };
  for (const t of today) c[t.status]++;
  const ext = props.ext;
  const extDown = !!ext && active.length > 0 && (!ext.seen || !ext.online || !ext.enabled);
  const used = c.done + c.running;
  const pct = Math.min(100, (used / MAX_PER_DAY) * 100);

  const nextIn = props.lastRefresh ? Math.max(0, Math.ceil((props.lastRefresh + REFRESH_MS - now) / 1000)) : null;
  const refreshedAgo = props.lastRefresh ? Math.round((now - props.lastRefresh) / 1000) : null;

  return (
    <aside className="card queue">
      <div className="card-head">
        <div>
          <h2>Cola y actividad</h2>
          <p className="sub">
            {nextIn === null
              ? 'Esperando datos…'
              : `Auto-refresco en ${nextIn}s · ${refreshedAgo !== null && refreshedAgo < 5 ? 'actualizado ahora' : `hace ${refreshedAgo}s`}`}
          </p>
        </div>
        <div className="head-tools">
          <span className="pill">
            {active.length} en cola · {MAX_PER_DAY}/día
          </span>
          <button className="icon-btn" onClick={props.onRefresh} aria-label="Actualizar cola" title="Actualizar">
            {Icon.refresh}
          </button>
        </div>
      </div>

      {!extDown && ext?.seen && ext.dryRun && active.length > 0 && (
        <div className="queue-warn test" role="status">
          {active.length === 1
            ? 'La extensión está en modo prueba: la tarea en cola se ensayará sin publicarse.'
            : `La extensión está en modo prueba: las ${active.length} tareas en cola se ensayarán sin publicarse.`}
        </div>
      )}

      {extDown && ext && (
        <div className="queue-warn" role="alert">
          {!ext.seen
            ? `Hay ${active.length} tareas en cola, pero la extensión del navegador nunca se ha conectado.`
            : !ext.online
              ? `Hay ${active.length} tareas en cola, pero la extensión no da señal desde ${ago(ext.secondsAgo)}. Enciende el ordenador y abre el navegador (Chrome o Edge).`
              : `Hay ${active.length} tareas en cola, pero la extensión está pausada. Actívala en sus opciones.`}
        </div>
      )}

      {list.length === 0 ? (
        <p className="empty pad">Aún no hay publicaciones en cola.</p>
      ) : (
        <ul className="task-list">
          {list.map((t) => (
            <TaskRow key={t.id} t={t} actions={props.actions} />
          ))}
        </ul>
      )}

      <div className="card-foot">
        <div className="quota">
          <div className="quota-head">
            <strong>Cupo de hoy</strong>
            <span className="mono">
              {used}/{MAX_PER_DAY}
            </span>
          </div>
          <div className="meter" role="progressbar" aria-valuemin={0} aria-valuemax={MAX_PER_DAY} aria-valuenow={used}>
            <span style={{ width: `${pct}%` }} />
          </div>
          <p className="muted small mono">
            {c.done} publicadas · {c.running} en curso · {c.pending} pendientes · {c.failed} fallidas
          </p>
        </div>
        <button className="btn-link" onClick={props.onSeeAll}>
          Ver todo el historial →
        </button>
      </div>
    </aside>
  );
}

/* ---------- Grupos ---------- */

function Groups(props: {
  groups: Group[];
  tasks: Task[];
  onAdd: (name: string, url: string) => Promise<void>;
  onToggle: (id: string, active: boolean) => Promise<void>;
  onUpdate: (id: string, changes: { name?: string; url?: string }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [msg, setMsg] = useState('');

  async function add() {
    setMsg('');
    try {
      await props.onAdd(name.trim(), url.trim());
      setName('');
      setUrl('');
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  const activeCount = props.groups.filter((g) => g.active).length;

  return (
    <div className="stack narrow">
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Añadir grupo</h2>
            <p className="sub">Pega el enlace del grupo de Facebook y ponle un nombre para identificarlo</p>
          </div>
        </div>
        <div className="card-body">
          <div className="form-grid">
            <label className="field">
              <span>Nombre</span>
              <input placeholder="Nombre (para ti)" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="field">
              <span>URL del grupo</span>
              <input
                placeholder="https://www.facebook.com/groups/…"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
          </div>
          {msg && <div className="alert">{msg}</div>}
        </div>
        <div className="card-foot">
          <button className="btn btn-primary" disabled={!name.trim() || !url.trim()} onClick={add}>
            Añadir grupo
          </button>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2>Mis grupos</h2>
            <p className="sub">Solo los grupos activos aparecen al publicar</p>
          </div>
          <span className="pill">
            {activeCount} activos · {props.groups.length} total
          </span>
        </div>
        {props.groups.length === 0 ? (
          <p className="empty pad">Aún no has añadido grupos.</p>
        ) : (
          <ul className="rows">
            {props.groups.map((g) => (
              <GroupRow
                key={g.id}
                group={g}
                tasks={props.tasks.filter((t) => t.group_id === g.id)}
                onToggle={props.onToggle}
                onUpdate={props.onUpdate}
                onDelete={props.onDelete}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function GroupRow(props: {
  group: Group;
  tasks: Task[];
  onToggle: (id: string, active: boolean) => Promise<void>;
  onUpdate: (id: string, changes: { name?: string; url?: string }) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}) {
  const g = props.group;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(g.name);
  const [url, setUrl] = useState(g.url);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const pending = props.tasks.filter((t) => t.status === 'pending').length;
  const running = props.tasks.some((t) => t.status === 'running');

  function startEdit() {
    setName(g.name);
    setUrl(g.url);
    setMsg('');
    setEditing(true);
  }

  async function save() {
    setBusy(true);
    setMsg('');
    try {
      const changes: { name?: string; url?: string } = {};
      if (name.trim() !== g.name) changes.name = name.trim();
      if (url.trim() !== g.url) changes.url = url.trim();
      if (changes.name !== undefined || changes.url !== undefined) await props.onUpdate(g.id, changes);
      setEditing(false);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    const parts = [`¿Borrar el grupo «${g.name}»?`];
    if (pending) parts.push(`Se cancelarán sus ${pending} publicaciones pendientes.`);
    parts.push('También se borra su historial de publicaciones. No se puede deshacer.');
    if (!window.confirm(parts.join('\n\n'))) return;
    setBusy(true);
    setMsg('');
    try {
      await props.onDelete(g.id);
    } catch (e) {
      setMsg((e as Error).message);
      setBusy(false);
    }
  }

  if (editing)
    return (
      <li className="row-edit">
        <div className="form-grid">
          <label className="field">
            <span>Nombre</span>
            <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          </label>
          <label className="field">
            <span>URL del grupo</span>
            <input value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
        </div>
        {msg && <div className="alert">{msg}</div>}
        <div className="btn-row">
          <button className="btn btn-primary btn-sm" disabled={busy || !name.trim() || !url.trim()} onClick={save}>
            {busy ? 'Guardando…' : 'Guardar'}
          </button>
          <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setEditing(false)}>
            Cancelar
          </button>
        </div>
      </li>
    );

  return (
    <li>
      <div className="row-main">
        <strong className="truncate">{g.name}</strong>
        <a className="row-sub truncate" href={g.url} target="_blank" rel="noreferrer">
          {g.url}
        </a>
        {pending > 0 && <span className="row-sub">{pending} pendiente(s)</span>}
        {msg && <span className="row-sub err">{msg}</span>}
      </div>
      <div className="row-tools">
        <button className="icon-btn" onClick={startEdit} disabled={busy} aria-label={`Editar ${g.name}`} title="Editar">
          {Icon.edit}
        </button>
        <button
          className="icon-btn danger"
          onClick={remove}
          disabled={busy || running}
          aria-label={`Borrar ${g.name}`}
          title={running ? 'Se está publicando en este grupo' : 'Borrar'}
        >
          {Icon.trash}
        </button>
        <label className="switch">
          <input type="checkbox" checked={g.active} onChange={(e) => props.onToggle(g.id, e.target.checked)} />
          <span className="track" aria-hidden="true" />
          <span className="switch-label">{g.active ? 'Activo' : 'Inactivo'}</span>
        </label>
      </div>
    </li>
  );
}

/* ---------- Estado ---------- */

function Status(props: {
  tasks: Task[];
  actions: TaskActions;
  onRefresh: () => void;
  loadEvents: (id: string) => Promise<TaskEvent[]>;
}) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const counts = props.tasks.reduce<Record<string, number>>((acc, t) => {
    acc[t.status] = (acc[t.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <section className="card narrow">
      <div className="card-head">
        <div>
          <h2>Estado de las publicaciones</h2>
          <p className="sub">Últimas 200 tareas, de la más reciente a la más antigua</p>
        </div>
        <button className="btn btn-secondary btn-sm" onClick={props.onRefresh}>
          <span className="ico">{Icon.refresh}</span>
          Actualizar
        </button>
      </div>

      <div className="stats">
        {(['pending', 'running', 'done', 'failed', 'cancelled'] as Task['status'][]).map((s) => (
          <div key={s} className={`stat ${s}`}>
            <span className="stat-num mono">{counts[s] ?? 0}</span>
            <span className="stat-label">{STATUS_LABEL[s]}</span>
          </div>
        ))}
      </div>

      {props.tasks.length === 0 ? (
        <p className="empty pad">Aún no hay publicaciones.</p>
      ) : (
        <ul className="task-list">
          {props.tasks.map((t) => (
            <li key={t.id} className={`task ${t.status}`}>
              <div className="task-main">
                <div className="task-title">
                  <span className="mono">{shortId(t.id)}</span>
                  <span className="sep">·</span>
                  <span className="truncate">{t.groups?.name ?? 'Grupo eliminado'}</span>
                </div>
                <div className="task-desc mono">
                  {t.status === 'done' ? `Publicada: ${fmt(t.done_at)}` : `Programada: ${fmt(t.scheduled_at)}`}
                  {t.attempts > 1 && ` · ${t.attempts} intentos`}
                </div>
                {t.outcome === 'dry_run' && (
                  <div className="task-desc test">
                    Modo prueba: se abrió el grupo y se preparó todo sin pulsar «Publicar». Para publicarla de verdad,
                    desactiva el modo prueba en la extensión y pulsa «Reintentar».
                  </div>
                )}
                {t.status === 'done' && (
                  <div className={`task-desc ${t.outcome === 'pending_approval' ? 'warn' : ''}`}>
                    {t.outcome === 'pending_approval'
                      ? 'Pendiente de aprobación del administrador'
                      : t.outcome === 'published'
                        ? 'Confirmada por Facebook'
                        : 'Sin aviso de Facebook que lo confirme'}
                    {t.evidence && <span className="evidence"> · «{t.evidence}»</span>}
                  </div>
                )}
                {t.error && <div className="task-desc err">{t.error}</div>}
                <div className="task-actions">
                  <TaskActionsBar t={t} actions={props.actions} all={props.tasks} />
                  <button className="btn-mini ghost" onClick={() => toggle(t.id)} aria-expanded={open.has(t.id)}>
                    {open.has(t.id) ? 'Ocultar registro' : 'Ver registro'}
                  </button>
                </div>
                {open.has(t.id) && <TaskLog taskId={t.id} load={props.loadEvents} />}
              </div>
              <StatusBadge status={t.status} outcome={t.outcome} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------- Textos de Facebook ---------- */

const FB_LISTS: { key: Exclude<keyof FbConfig, 'selectors'>; label: string; help: string }[] = [
  { key: 'openComposerTexts', label: 'Abrir la ventana de publicar', help: 'El botón del grupo empieza por alguno de estos textos' },
  { key: 'postButtonLabels', label: 'Botón «Publicar»', help: 'Texto exacto del botón que publica' },
  { key: 'photoButtonLabels', label: 'Botón de fotos', help: 'Texto exacto del botón para adjuntar imágenes' },
  { key: 'successTexts', label: 'Avisos de publicación correcta', help: 'Frases del aviso que confirma que salió' },
  { key: 'pendingApprovalTexts', label: 'Avisos de pendiente de aprobación', help: 'Frases que indican que un admin debe aprobarla' },
  { key: 'errorTexts', label: 'Avisos de error', help: 'Frases de error dentro de la ventana de publicar' },
];

const FB_SELECTORS: { key: keyof FbConfig['selectors']; label: string }[] = [
  { key: 'dialog', label: 'Ventana de publicar' },
  { key: 'textbox', label: 'Cuadro de texto' },
  { key: 'notices', label: 'Zonas de avisos' },
];

type FbDraft = Record<Exclude<keyof FbConfig, 'selectors'>, string> & FbConfig['selectors'];

const toDraft = (c: FbConfig): FbDraft => ({
  ...(Object.fromEntries(FB_LISTS.map(({ key }) => [key, c[key].join('\n')])) as Record<
    Exclude<keyof FbConfig, 'selectors'>,
    string
  >),
  ...c.selectors,
});

const fromDraft = (d: FbDraft): FbConfig => ({
  ...(Object.fromEntries(
    FB_LISTS.map(({ key }) => [
      key,
      d[key]
        .split('\n')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean),
    ]),
  ) as Record<Exclude<keyof FbConfig, 'selectors'>, string[]>),
  selectors: { dialog: d.dialog.trim(), textbox: d.textbox.trim(), notices: d.notices.trim() },
});

/** Textos y selectores con los que la extensión reconoce Facebook. Se corrigen aquí sin tocar la extensión. */
function FbTexts(props: {
  load: () => Promise<FbConfigResponse>;
  save: (c: FbConfig) => Promise<unknown>;
  reset: () => Promise<unknown>;
}) {
  const [info, setInfo] = useState<FbConfigResponse | null>(null);
  const [draft, setDraft] = useState<FbDraft | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const reload = useCallback(async () => {
    try {
      const r = await props.load();
      setInfo(r);
      setDraft(toDraft(r.config));
      setErr('');
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [props]);

  // Se carga una sola vez, al desplegar la tarjeta
  useEffect(() => {
    if (open && !info) reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function run(fn: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMsg('');
    setErr('');
    try {
      await fn();
      await reload();
      setMsg(done);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card narrow">
      <button type="button" className="card-head card-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <div>
          <h2>Textos de Facebook</h2>
          <p className="sub">
            Cómo reconoce la extensión los botones y avisos de Facebook. Si Facebook cambia un texto, corrígelo aquí:
            la extensión lo descarga en cada publicación, sin reinstalarla.
          </p>
        </div>
        <span className="ico chevron">{Icon.chevron}</span>
      </button>
      {open && (
        <>
          <div className="card-body">
            {!draft ? (
              <p className="muted small">{err ? `No se pudo cargar: ${err}` : 'Cargando…'}</p>
            ) : (
              <>
                <p className="muted small">
                  {info?.custom
                    ? `Personalizados · guardados el ${fmt(info.updatedAt)}`
                    : 'Valores de fábrica'}{' '}
                  · un texto por línea, en minúsculas.
                </p>
                <div className="fb-grid">
                  {FB_LISTS.map(({ key, label, help }) => (
                    <label key={key} className="field">
                      <span>{label}</span>
                      <textarea
                        rows={4}
                        value={draft[key]}
                        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                      />
                      <small className="muted">{help}</small>
                    </label>
                  ))}
                </div>
                <details className="fb-advanced">
                  <summary>Selectores avanzados</summary>
                  <div className="fb-grid">
                    {FB_SELECTORS.map(({ key, label }) => (
                      <label key={key} className="field">
                        <span>{label}</span>
                        <input
                          className="mono"
                          value={draft[key]}
                          onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
                        />
                      </label>
                    ))}
                  </div>
                </details>
              </>
            )}
            {err && draft && <div className="alert">{err}</div>}
            {msg && <div className="notice">{msg}</div>}
          </div>
          <div className="card-foot">
            <div className="btn-row">
              <button
                className="btn btn-primary"
                disabled={busy || !draft}
                onClick={() => draft && run(() => props.save(fromDraft(draft)), 'Textos guardados. Se usarán en la próxima publicación.')}
              >
                Guardar textos
              </button>
              <button
                className="btn btn-secondary"
                disabled={busy || !info?.custom}
                onClick={() => {
                  if (window.confirm('¿Volver a los textos de fábrica? Se perderán tus cambios.'))
                    run(props.reset, 'Restaurados los textos de fábrica.');
                }}
              >
                Restaurar los de fábrica
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

/* ---------- Conexión ---------- */

function Connection(props: { config: Config; onSave: (c: Config) => void }) {
  const [backendUrl, setBackendUrl] = useState(props.config.backendUrl);
  const [apiKey, setApiKey] = useState(props.config.apiKey);

  return (
    <section className="card narrow-sm">
      <div className="connect-hero">
        <img src="/logo-mark.png" alt="" width="72" height="72" />
        <div className="connect-name">FB Publisher</div>
      </div>
      <div className="card-head">
        <div>
          <h2>Conexión con el backend</h2>
          <p className="sub">Se guarda solo en este navegador y se envía en la cabecera x-api-key</p>
        </div>
      </div>
      <div className="card-body">
        <label className="field">
          <span>URL del backend</span>
          <input
            id="url"
            placeholder="http://localhost:3000"
            value={backendUrl}
            onChange={(e) => setBackendUrl(e.target.value)}
          />
        </label>
        <label className="field">
          <span>Clave de API</span>
          <input id="key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </label>
      </div>
      <div className="card-foot">
        <button
          className="btn btn-primary"
          disabled={!backendUrl.trim() || !apiKey.trim()}
          onClick={() => props.onSave({ backendUrl: backendUrl.trim(), apiKey: apiKey.trim() })}
        >
          Guardar
        </button>
      </div>
    </section>
  );
}
