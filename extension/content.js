// Content script: escribe y publica en la página de un grupo de Facebook.
// OJO: Facebook cambia su HTML con frecuencia. Si algo falla, ajusta los textos/selectores de aquí.

const OPEN_COMPOSER_TEXTS = ['escribe algo', 'write something', 'crear una publicación', 'create a public post'];
const POST_BUTTON_LABELS = ['publicar', 'post'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const human = (min, max) => sleep(min + Math.random() * (max - min));

async function waitFor(fn, timeoutMs = 15000, step = 400) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const el = fn();
    if (el) return el;
    await sleep(step);
  }
  return null;
}

function findOpenComposerButton() {
  const candidates = document.querySelectorAll('[role="button"], div[tabindex="0"]');
  for (const el of candidates) {
    const text = (el.innerText || '').trim().toLowerCase();
    if (text && text.length < 80 && OPEN_COMPOSER_TEXTS.some((t) => text.startsWith(t))) return el;
  }
  return null;
}

function findDialog() {
  return document.querySelector('[role="dialog"]');
}

function findTextbox(dialog) {
  return dialog.querySelector('[role="textbox"][contenteditable="true"]');
}

function findPostButton(dialog) {
  const buttons = dialog.querySelectorAll('[role="button"], button');
  for (const b of buttons) {
    const label = (b.getAttribute('aria-label') || b.innerText || '').trim().toLowerCase();
    const disabled = b.getAttribute('aria-disabled') === 'true';
    if (!disabled && POST_BUTTON_LABELS.includes(label)) return b;
  }
  return null;
}

async function publish(text) {
  await human(1500, 3500); // dejar que cargue el feed del grupo

  const opener = await waitFor(findOpenComposerButton, 20000);
  if (!opener) throw new Error('No se encontró el cuadro para escribir. ¿Eres miembro del grupo y estás logueado?');
  opener.click();

  const dialog = await waitFor(findDialog, 10000);
  if (!dialog) throw new Error('No se abrió la ventana de publicación');

  const textbox = await waitFor(() => findTextbox(dialog), 10000);
  if (!textbox) throw new Error('No se encontró el campo de texto');
  textbox.focus();
  await human(500, 1200);

  // Escribir línea por línea para que Facebook registre el contenido
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    document.execCommand('insertText', false, lines[i]);
    if (i < lines.length - 1) document.execCommand('insertParagraph', false);
    await human(150, 400);
  }
  await human(1500, 3000);

  const postBtn = await waitFor(() => findPostButton(dialog), 10000);
  if (!postBtn) throw new Error('No se encontró el botón Publicar (o está deshabilitado)');
  postBtn.click();

  // La ventana se cierra cuando la publicación se envía
  const closed = await waitFor(() => !document.contains(dialog) || !findDialog(), 25000);
  if (!closed) throw new Error('Facebook no confirmó la publicación (la ventana sigue abierta)');
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'PUBLISH') return;
  publish(msg.text)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
  return true; // respuesta asíncrona
});
