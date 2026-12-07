import { useCallback, useEffect, useMemo, useState } from 'react';
import { createApi, loadConfig, saveConfig, type Config, type Group, type Task } from './api';

type Tab = 'publicar' | 'grupos' | 'estado' | 'conexion';

const STATUS_LABEL: Record<Task['status'], string> = {
  pending: 'Pendiente',
  running: 'Publicando…',
  done: 'Publicada',
  failed: 'Falló',
};

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' }) : '—';

export default function App() {
  const [config, setConfig] = useState<Config>(loadConfig);
  const configured = Boolean(config.backendUrl && config.apiKey);
  const [tab, setTab] = useState<Tab>(configured ? 'publicar' : 'conexion');
  const api = useMemo(() => createApi(config), [config]);

  const [groups, setGroups] = useState<Group[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState('');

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
      setError('');
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);

  useEffect(() => {
    if (!configured) return;
    refreshGroups();
    refreshTasks();
    const id = setInterval(refreshTasks, 30_000);
    return () => clearInterval(id);
  }, [configured, refreshGroups, refreshTasks]);

  return (
    <div className="app">
      <header>
        <h1>FB Publisher</h1>
        <nav>
          {(
            [
              ['publicar', 'Publicar'],
              ['grupos', 'Grupos'],
              ['estado', 'Estado'],
              ['conexion', 'Conexión'],
            ] as [Tab, string][]
          ).map(([id, label]) => (
            <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </nav>
      </header>

      {error && <p className="error">{error}</p>}

      {tab === 'publicar' && (
        <Compose
          groups={groups.filter((g) => g.active)}
          disabled={!configured}
          onCreate={async (content, ids, variants) => {
            await api.createPost(content, ids, variants);
            await refreshTasks();
            setTab('estado');
          }}
        />
      )}

      {tab === 'grupos' && (
        <Groups
          groups={groups}
          onAdd={async (name, url) => {
            await api.addGroup(name, url);
            await refreshGroups();
          }}
          onToggle={async (id, active) => {
            await api.setGroupActive(id, active);
            await refreshGroups();
          }}
        />
      )}

      {tab === 'estado' && <Status tasks={tasks} onRefresh={refreshTasks} />}

      {tab === 'conexion' && (
        <Connection
          config={config}
          onSave={(c) => {
            saveConfig(c);
            setConfig(c);
            setTab('publicar');
          }}
        />
      )}
    </div>
  );
}

function Compose(props: {
  groups: Group[];
  disabled: boolean;
  onCreate: (content: string, groupIds: string[], variants: Record<string, string>) => Promise<void>;
}) {
  const [content, setContent] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [variants, setVariants] = useState<Record<string, string>>({});
  const [showVariants, setShowVariants] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allSelected = props.groups.length > 0 && selected.size === props.groups.length;

  async function submit() {
    setBusy(true);
    setMsg('');
    try {
      const ids = [...selected];
      const used: Record<string, string> = {};
      for (const id of ids) if (variants[id]?.trim()) used[id] = variants[id];
      await props.onCreate(content, ids, used);
      setContent('');
      setSelected(new Set());
      setVariants({});
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <label htmlFor="content">Publicación</label>
      <textarea
        id="content"
        rows={8}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        placeholder="Escribe aquí el texto que se publicará en los grupos…"
      />

      <div className="row">
        <h2>Grupos ({selected.size} de {props.groups.length})</h2>
        <button
          className="link"
          onClick={() => setSelected(allSelected ? new Set() : new Set(props.groups.map((g) => g.id)))}
        >
          {allSelected ? 'Quitar todos' : 'Seleccionar todos'}
        </button>
      </div>

      {props.groups.length === 0 && <p className="muted">Primero añade grupos en la pestaña Grupos.</p>}

      <ul className="list">
        {props.groups.map((g) => (
          <li key={g.id}>
            <label className="check">
              <input type="checkbox" checked={selected.has(g.id)} onChange={() => toggle(g.id)} />
              <span>{g.name}</span>
            </label>
            {showVariants && selected.has(g.id) && (
              <textarea
                rows={3}
                value={variants[g.id] ?? ''}
                onChange={(e) => setVariants({ ...variants, [g.id]: e.target.value })}
                placeholder="Texto distinto para este grupo (opcional)"
              />
            )}
          </li>
        ))}
      </ul>

      <label className="check">
        <input type="checkbox" checked={showVariants} onChange={(e) => setShowVariants(e.target.checked)} />
        <span>Cambiar el texto por grupo (recomendado para evitar bloqueos)</span>
      </label>

      <button
        className="primary"
        disabled={busy || props.disabled || !content.trim() || selected.size === 0}
        onClick={submit}
      >
        {busy ? 'Programando…' : `Programar en ${selected.size} grupo(s)`}
      </button>
      {msg && <p className="error">{msg}</p>}
      <p className="muted">
        Se publicarán una a una, con 15 a 40 minutos entre cada una, mientras Chrome esté abierto con la extensión.
      </p>
    </section>
  );
}

function Groups(props: {
  groups: Group[];
  onAdd: (name: string, url: string) => Promise<void>;
  onToggle: (id: string, active: boolean) => Promise<void>;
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

  return (
    <section>
      <h2>Añadir grupo</h2>
      <input placeholder="Nombre (para ti)" value={name} onChange={(e) => setName(e.target.value)} />
      <input
        placeholder="https://www.facebook.com/groups/…"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <button className="primary" disabled={!name.trim() || !url.trim()} onClick={add}>
        Añadir
      </button>
      {msg && <p className="error">{msg}</p>}

      <h2>Mis grupos ({props.groups.length})</h2>
      <ul className="list">
        {props.groups.map((g) => (
          <li key={g.id} className="row">
            <div>
              <strong>{g.name}</strong>
              <div className="muted small">{g.url}</div>
            </div>
            <label className="check">
              <input type="checkbox" checked={g.active} onChange={(e) => props.onToggle(g.id, e.target.checked)} />
              <span>Activo</span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Status(props: { tasks: Task[]; onRefresh: () => void }) {
  const counts = props.tasks.reduce<Record<string, number>>((acc, t) => {
    acc[t.status] = (acc[t.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <section>
      <div className="row">
        <h2>Estado de las publicaciones</h2>
        <button className="link" onClick={props.onRefresh}>
          Actualizar
        </button>
      </div>
      <p className="muted">
        {counts.pending ?? 0} pendientes · {counts.done ?? 0} publicadas · {counts.failed ?? 0} fallidas
      </p>
      <ul className="list">
        {props.tasks.map((t) => (
          <li key={t.id}>
            <div className="row">
              <strong>{t.groups?.name ?? 'Grupo eliminado'}</strong>
              <span className={`badge ${t.status}`}>{STATUS_LABEL[t.status]}</span>
            </div>
            <div className="muted small">
              {t.status === 'done' ? `Publicada: ${fmt(t.done_at)}` : `Programada: ${fmt(t.scheduled_at)}`}
            </div>
            {t.error && <div className="error small">{t.error}</div>}
          </li>
        ))}
        {props.tasks.length === 0 && <li className="muted">Aún no hay publicaciones.</li>}
      </ul>
    </section>
  );
}

function Connection(props: { config: Config; onSave: (c: Config) => void }) {
  const [backendUrl, setBackendUrl] = useState(props.config.backendUrl);
  const [apiKey, setApiKey] = useState(props.config.apiKey);

  return (
    <section>
      <h2>Conexión con el backend</h2>
      <label htmlFor="url">URL del backend</label>
      <input
        id="url"
        placeholder="http://localhost:3000"
        value={backendUrl}
        onChange={(e) => setBackendUrl(e.target.value)}
      />
      <label htmlFor="key">Clave de API</label>
      <input id="key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
      <button
        className="primary"
        disabled={!backendUrl.trim() || !apiKey.trim()}
        onClick={() => props.onSave({ backendUrl: backendUrl.trim(), apiKey: apiKey.trim() })}
      >
        Guardar
      </button>
    </section>
  );
}
