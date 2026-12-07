// Service worker: consulta tareas vencidas y las ejecuta una a una.

const ALARM = 'poll-tasks';
let busy = false;

chrome.runtime.onInstalled.addListener(() => chrome.alarms.create(ALARM, { periodInMinutes: 1 }));
chrome.runtime.onStartup.addListener(() => chrome.alarms.create(ALARM, { periodInMinutes: 1 }));
chrome.alarms.onAlarm.addListener((a) => a.name === ALARM && poll());

async function getConfig() {
  const { backendUrl, apiKey, enabled = true } = await chrome.storage.local.get([
    'backendUrl',
    'apiKey',
    'enabled',
  ]);
  return { backendUrl: (backendUrl || '').replace(/\/$/, ''), apiKey, enabled };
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

    await runTask(task);
    await api(`/tasks/${task.id}/result`, { method: 'POST', body: JSON.stringify({ ok: true }) });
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

async function runTask(task) {
  const tab = await chrome.tabs.create({ url: task.groupUrl, active: false });
  try {
    await waitForTabComplete(tab.id);
    const result = await sendToTab(tab.id, { type: 'PUBLISH', text: task.text });
    if (!result || !result.ok) throw new Error(result?.error || 'No se pudo publicar');
  } finally {
    // Pequeña espera para que Facebook termine de enviar antes de cerrar
    await new Promise((r) => setTimeout(r, 4000));
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}
