const $ = (id) => document.getElementById(id);

/** "app.up.railway.app/" → "https://app.up.railway.app" */
function normalizeUrl(u) {
  let url = (u || '').trim().replace(/\/+$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  return url;
}

function showStatus(ok, message, at) {
  const el = $('status');
  el.className = ok === null ? '' : ok ? 'ok' : 'err';
  el.textContent = message + (at ? ` (${new Date(at).toLocaleTimeString()})` : '');
}

chrome.storage.local.get(['backendUrl', 'apiKey', 'enabled', 'dryRun', 'lastConnection']).then((s) => {
  $('backendUrl').value = s.backendUrl || '';
  $('apiKey').value = s.apiKey || '';
  $('enabled').checked = s.enabled !== false;
  // El modo prueba está activado hasta que se desactive a propósito
  $('dryRun').checked = s.dryRun !== false;
  if (s.lastConnection) {
    showStatus(s.lastConnection.ok, 'Última conexión: ' + s.lastConnection.message, s.lastConnection.at);
  }
});

async function testConnection() {
  showStatus(null, 'Probando conexión…');
  $('test').disabled = true;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'TEST_CONNECTION' });
    showStatus(r.ok, (r.ok ? '✓ ' : '✗ ') + r.message);
  } catch (err) {
    showStatus(false, '✗ No se pudo probar: ' + (err.message || err));
  } finally {
    $('test').disabled = false;
  }
}

$('save').addEventListener('click', async () => {
  const url = normalizeUrl($('backendUrl').value);
  $('backendUrl').value = url;
  await chrome.storage.local.set({
    backendUrl: url,
    apiKey: $('apiKey').value.trim(),
    enabled: $('enabled').checked,
    dryRun: $('dryRun').checked,
  });
  // Tras guardar se comprueba la conexión al momento
  await testConnection();
});

$('test').addEventListener('click', testConnection);

// Abre el panel web (la misma URL del backend) en una pestaña nueva
$('openPanel').addEventListener('click', () => {
  const url = normalizeUrl($('backendUrl').value);
  if (!url) {
    showStatus(false, '✗ Escribe primero la URL del backend: es la dirección del panel.');
    return;
  }
  chrome.tabs.create({ url });
});
