// Service worker: consulta tareas vencidas cada 30 s (mínimo del navegador) y las ejecuta una a una.
// Funciona igual en Chrome y en Edge (ambos son Chromium y usan la misma API de extensiones).

const ALARM = 'poll-tasks';
let busy = false;

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }));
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
  return { backendUrl: (backendUrl || '').replace(/\/$/, ''), apiKey, enabled, dryRun: dryRun !== false };
}

async function api(path, options = {}) {
  const { backendUrl, apiKey } = await getConfig();
  const res = await fetch(`${backendUrl}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, ...(options.headers || {}) },
  });
  if (!res.ok) throw new Error(`API ${res.status}`);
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
  } catch (_) {
    /* backend caído o anterior a esta función */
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
