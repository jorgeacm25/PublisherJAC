const $ = (id) => document.getElementById(id);

chrome.storage.local.get(['backendUrl', 'apiKey', 'enabled']).then((s) => {
  $('backendUrl').value = s.backendUrl || '';
  $('apiKey').value = s.apiKey || '';
  $('enabled').checked = s.enabled !== false;
});

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    backendUrl: $('backendUrl').value.trim(),
    apiKey: $('apiKey').value.trim(),
    enabled: $('enabled').checked,
  });
  $('status').textContent = 'Guardado.';
  setTimeout(() => ($('status').textContent = ''), 2000);
});
