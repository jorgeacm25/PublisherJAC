export type Group = { id: string; name: string; url: string; active: boolean };

export type Task = {
  id: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  scheduled_at: string;
  done_at: string | null;
  attempts: number;
  error: string | null;
  groups: { name: string; url: string } | null;
  posts: { content: string } | null;
};

export type UploadedImage = { id: string; url: string };

export type Pace = 'fast' | 'normal' | 'safe';
export type PaceInfo = { label: string; minSec: number; maxSec: number };
export type AppConfig = {
  maxPerDay: number;
  maxImagesPerPost: number;
  timeZone: string;
  defaultPace: Pace;
  paces: Record<Pace, PaceInfo>;
};

export type Config = { backendUrl: string; apiKey: string };

const KEY = 'fb-publisher-config';

export function loadConfig(): Config {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw) as Config;
  } catch {
    /* ignorar */
  }
  // El panel lo sirve el propio backend, así que por defecto usa su mismo origen
  return { backendUrl: window.location.origin, apiKey: '' };
}

export function saveConfig(config: Config) {
  try {
    localStorage.setItem(KEY, JSON.stringify(config));
  } catch {
    /* ignorar */
  }
}

export function createApi(config: Config) {
  const base = config.backendUrl.replace(/\/$/, '');

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) {
      let detail = '';
      try {
        const body = await res.json();
        detail = typeof body.error === 'string' ? body.error : JSON.stringify(body.error);
      } catch {
        /* sin cuerpo */
      }
      throw new Error(`Error ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    return res.json() as Promise<T>;
  }

  return {
    groups: () => request<Group[]>('/groups'),
    addGroup: (name: string, url: string) =>
      request<Group>('/groups', { method: 'POST', body: JSON.stringify({ name, url }) }),
    setGroupActive: (id: string, active: boolean) =>
      request<Group>(`/groups/${id}`, { method: 'PATCH', body: JSON.stringify({ active }) }),
    tasks: () => request<Task[]>('/tasks'),
    createPost: (
      content: string,
      groupIds: string[],
      variants: Record<string, string>,
      imageUrls: string[] = [],
      pace?: Pace,
    ) =>
      request('/posts', {
        method: 'POST',
        body: JSON.stringify({ content, groupIds, variants, imageUrls, pace }),
      }),
    config: () => request<AppConfig>('/config'),
    /** Sube una imagen (el archivo va tal cual en el cuerpo) y devuelve su URL pública absoluta. */
    uploadImage: async (file: File): Promise<UploadedImage> => {
      const img = await request<{ id: string; path: string }>('/images', {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      return { id: img.id, url: `${base}${img.path}` };
    },
  };
}
