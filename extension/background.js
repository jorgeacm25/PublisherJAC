// Service worker: consulta tareas vencidas cada 30 s (mínimo del navegador) y las ejecuta una a una.
// Funciona igual en Chrome y en Edge (ambos son Chromium y usan la misma API de extensiones).

const ALARM = 'poll-tasks';
let busy = false;

// La alarma se crea al instalar, al abrir el navegador y cada vez que arranca el service worker
// (por si se perdió). Así la extensión siempre consulta cada 30 s.
async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM);
  if (!existing) chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
}
// Al pulsar el icono de la extensión se abre su página en una pestaña (o se enfoca si ya está abierta)
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());

chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);
ensureAlarm();
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== ALARM) return;
  heartbeat();
  poll();
});

async function getConfig() {
  const { backendUrl, apiKey, enabled = true, dryRun } = await chrome.storage.local.get([
    'backendUrl',
    'apiKey',
    'enabled',
    'dryRun',
  ]);
  // Modo prueba activado por defecto: hay que desactivarlo a propósito en las opciones
  return { backendUrl: normalizeUrl(backendUrl), apiKey: (apiKey || '').trim(), enabled, dryRun: dryRun !== false };
}

/** "app.up.railway.app/" → "https://app.up.railway.app" (sin barra final y con protocolo). */
function normalizeUrl(u) {
  let url = (u || '').trim().replace(/\/+$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  return url;
}

/** Explica en palabras un fallo de conexión con el backend. */
function describeError(err) {
  if (err && err.status === 401) return 'La clave de API no coincide con la del servidor (variable API_KEY en Railway).';
  if (err && err.status === 404) return 'El servidor responde pero no reconoce la extensión: puede ser una versión antigua o la URL no es la del panel.';
  if (err && err.status) return `El servidor respondió con un error ${err.status}.`;
  return 'No se pudo llegar al servidor. Revisa la URL: debe ser la dirección de Railway, la misma con la que abres el panel.';
}

async function saveConnection(ok, message) {
  await chrome.storage.local.set({ lastConnection: { ok, message, at: new Date().toISOString() } });
}

/** Diagnóstico completo para el botón «Probar conexión» de las opciones. */
async function checkConnection() {
  const { backendUrl, apiKey, enabled, dryRun } = await getConfig();
  let result;
  if (!backendUrl) result = { ok: false, message: 'Falta la URL del backend.' };
  else if (!apiKey) result = { ok: false, message: 'Falta la clave de API.' };
  else {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch(`${backendUrl}/health`, { signal: ctrl.signal });
      clearTimeout(timer);
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.ok !== true) {
        result = { ok: false, message: 'Esa URL responde, pero no es el servidor de FB Publisher. Usa la dirección del panel.' };
      }
    } catch (_) {
      result = { ok: false, message: describeError(null) };
    }
    if (!result) {
      try {
        await api('/extension/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ version: chrome.runtime.getManifest().version, enabled, busy, dryRun }),
        });
        result = {
          ok: true,
          message: `Conectada a ${backendUrl}. En el panel aparecerá «Extensión ${dryRun ? 'en modo prueba' : 'activa'}».`,
        };
      } catch (err) {
        result = { ok: false, message: describeError(err) };
      }
    }
  }
  await saveConnection(result.ok, result.message);
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'TEST_CONNECTION') return;
  checkConnection().then(sendResponse, (err) => sendResponse({ ok: false, message: String(err.message || err) }));
  return true; // respuesta asíncrona
});

async function api(path, options = {}) {
  const { backendUrl, apiKey } = await getConfig();
  const res = await fetch(`${backendUrl}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, ...(options.headers || {}) },
  });
  if (!res.ok) {
    const err = new Error(`API ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Avisa al backend de que la extensión está viva (también si está pausada o publicando),
// para que el panel muestre su estado. Si falla, no pasa nada: se reintenta en 30 s.
async function heartbeat() {
  const { backendUrl, apiKey, enabled, dryRun } = await getConfig();
  if (!backendUrl || !apiKey) return;
  try {
    await api('/extension/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ version: chrome.runtime.getManifest().version, enabled, busy, dryRun }),
    });
    await saveConnection(true, `Conectada a ${backendUrl}`);
  } catch (err) {
    // Se guarda para que la página de opciones muestre qué falla
    await saveConnection(false, describeError(err));
  }
}

async function poll() {
  if (busy) return;
  const { backendUrl, apiKey, enabled } = await getConfig();
  if (!enabled || !backendUrl || !apiKey) return;

  busy = true;
  let taskId = null;
  try {
    const { task } = await api('/tasks/next');
    if (!task) return;
    taskId = task.id;

    const result = await runTask(task);
    await api(`/tasks/${task.id}/result`, {
      method: 'POST',
      body: JSON.stringify({ ok: true, outcome: result.outcome, evidence: result.evidence }),
    });
  } catch (err) {
    console.error('Error en tarea', err);
    if (taskId) {
      try {
        await api(`/tasks/${taskId}/result`, {
          method: 'POST',
          body: JSON.stringify({ ok: false, error: String(err.message || err) }),
        });
      } catch (_) {
        /* el backend recuperará la tarea atascada */
      }
    }
  } finally {
    busy = false;
  }
}

function waitForTabComplete(tabId, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('La página del grupo tardó demasiado en cargar'));
    }, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function sendToTab(tabId, message, retries = 5) {
  for (let i = 0; i < retries; i++) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (_) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  throw new Error('El script de la página no respondió');
}

// Descarga las imágenes antes de abrir Facebook: si alguna falla, la tarea falla sin tocar el grupo.
// Se envían como data URL porque los mensajes entre la extensión y la página solo admiten JSON.
async function downloadImages(urls = []) {
  const images = [];
  for (let i = 0; i < urls.length; i++) {
    const res = await fetch(urls[i]);
    if (!res.ok) throw new Error(`No se pudo descargar la imagen ${i + 1} (HTTP ${res.status})`);
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) throw new Error(`La imagen ${i + 1} no es una imagen válida`);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let j = 0; j < bytes.length; j += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(j, j + 0x8000));
    }
    const dataUrl = `data:${blob.type};base64,${btoa(binary)}`;
    const ext = blob.type.split('/')[1].replace('jpeg', 'jpg');
    images.push({ name: `imagen-${i + 1}.${ext}`, type: blob.type, dataUrl });
  }
  return images;
}

// Registro paso a paso de la tarea en el backend. Si falla, no interrumpe la publicación.
async function logEvent(taskId, step, status, detail, at) {
  try {
    await api(`/tasks/${taskId}/events`, {
      method: 'POST',
      body: JSON.stringify({ step, status, detail: detail ? String(detail).slice(0, 1000) : undefined, at }),
    });
  } catch (_) {
    /* backend anterior o caído */
  }
}

// Textos y selectores de Facebook editados en el panel. Si no se pueden descargar,
// el script de la página usa los suyos por defecto.
async function loadFbConfig(taskId) {
  try {
    const { config } = await api('/fb-config');
    return config;
  } catch (err) {
    await logEvent(taskId, 'fb_config', 'info', `Sin textos del servidor (${err.message}); se usan los de fábrica`);
    return null;
  }
}

async function runTask(task) {
  const { dryRun } = await getConfig();
  const config = await loadFbConfig(task.id);

  let images = [];
  if (task.imageUrls?.length) {
    try {
      images = await downloadImages(task.imageUrls);
      await logEvent(task.id, 'download_images', 'ok', `${images.length} imagen(es) descargadas`);
    } catch (err) {
      await logEvent(task.id, 'download_images', 'error', err.message);
      throw err;
    }
  }

  const tab = await chrome.tabs.create({ url: task.groupUrl, active: false });
  try {
    try {
      await waitForTabComplete(tab.id);
      await logEvent(task.id, 'open_group', 'ok', task.groupUrl);
    } catch (err) {
      await logEvent(task.id, 'open_group', 'error', err.message);
      throw err;
    }

    let result;
    try {
      result = await sendToTab(tab.id, { type: 'PUBLISH', text: task.text, images, config, dryRun });
    } catch (err) {
      await logEvent(task.id, 'page', 'error', err.message);
      throw err;
    }
    // El script de la página devuelve su registro en orden, con la hora de cada paso
    for (const e of result?.events || []) await logEvent(task.id, e.step, e.status, e.detail, e.at);
    if (!result || !result.ok) throw new Error(result?.error || 'No se pudo publicar');
    return result;
  } finally {
    // Pequeña espera para que Facebook termine de enviar antes de cerrar
    await new Promise((r) => setTimeout(r, 4000));
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}
