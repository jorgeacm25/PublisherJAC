// Content script: escribe y publica en la página de un grupo de Facebook.
// Los textos y selectores llegan del backend (se editan en el panel, en Conexión → Textos de Facebook).
// Los de aquí abajo solo se usan si no se pudieron descargar.

const DEFAULT_CONFIG = {
  openComposerTexts: ['escribe algo', 'write something', 'crear una publicación', 'create a public post'],
  postButtonLabels: ['publicar', 'post'],
  photoButtonLabels: ['foto/video', 'photo/video', 'foto', 'photo'],
  pendingApprovalTexts: [
    'pendiente de aprobación',
    'pendiente de revisión',
    'un administrador',
    'los administradores',
    'pending approval',
    'pending review',
    'an admin',
    'admins will review',
  ],
  successTexts: ['se publicó', 'se compartió', 'tu publicación ya está', 'your post is now', 'post shared', 'posted'],
  errorTexts: ['no se pudo publicar', 'algo salió mal', 'inténtalo de nuevo', "couldn't post", 'something went wrong', 'try again'],
  selectors: {
    dialog: '[role="dialog"]',
    textbox: '[role="textbox"][contenteditable="true"], [contenteditable="true"][data-lexical-editor="true"]',
    notices: '[role="alert"], [role="status"], [aria-live="polite"], [aria-live="assertive"]',
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const human = (min, max) => sleep(min + Math.random() * (max - min));
const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();

async function waitFor(fn, timeoutMs = 15000, step = 400) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const el = fn();
    if (el) return el;
    await sleep(step);
  }
  return null;
}

/** Error con el paso en el que ocurrió, para el registro de la tarea. */
class StepError extends Error {
  constructor(step, message) {
    super(message);
    this.step = step;
  }
}

function findOpenComposerButton(cfg) {
  const candidates = document.querySelectorAll('[role="button"], div[tabindex="0"]');
  for (const el of candidates) {
    const text = norm(el.innerText);
    if (text && text.length < 80 && cfg.openComposerTexts.some((t) => text.startsWith(t))) return el;
  }
  return null;
}

const labelOf = (b) => norm(b.getAttribute('aria-label') || b.innerText);

/** Visible en pantalla (Facebook deja en la página muchas ventanas y campos ocultos). */
function isVisible(el) {
  if (!el || !document.contains(el)) return false;
  const r = el.getBoundingClientRect();
  const st = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
}

/** Hay un botón «Publicar» (aunque esté desactivado porque aún no hay texto). */
function hasPostButton(cfg, root) {
  for (const b of root.querySelectorAll('[role="button"], button')) {
    if (cfg.postButtonLabels.includes(labelOf(b))) return true;
  }
  return false;
}

/** La ventana de publicar que contiene este campo de texto. */
function containerFor(cfg, box) {
  const d = box.closest(cfg.selectors.dialog);
  if (d && isVisible(d)) return d;
  // Sin ventana marcada como diálogo: el contenedor más cercano que tenga el botón «Publicar»
  let el = box.parentElement;
  for (let i = 0; el && i < 25; i++, el = el.parentElement) {
    if (hasPostButton(cfg, el)) return el;
  }
  return null;
}

/**
 * Busca el campo de texto visible de la ventana de publicar recién abierta y su ventana.
 * No se fía de «la primera ventana» de la página: Facebook tiene varias ocultas (chat, menús…).
 * Prefiere los campos que no existían antes de pulsar el botón.
 */
function findComposer(cfg, before) {
  const boxes = [...document.querySelectorAll(cfg.selectors.textbox)].filter(isVisible);
  const candidates = [...boxes.filter((b) => !before.has(b)).reverse(), ...boxes.filter((b) => before.has(b)).reverse()];
  for (const box of candidates) {
    const dialog = containerFor(cfg, box);
    if (dialog) return { dialog, textbox: box };
  }
  return null;
}

/** Qué hay en la página cuando no aparece el campo de texto, para el registro. */
function composerDiagnostics(cfg) {
  const dialogs = [...document.querySelectorAll(cfg.selectors.dialog)];
  const boxes = [...document.querySelectorAll(cfg.selectors.textbox)];
  const editables = [...document.querySelectorAll('[contenteditable="true"]')].filter(isVisible);
  const first = editables[0];
  const hint = first
    ? ` Primer editable visible: role=${first.getAttribute('role') || '—'}, aria-label=«${(first.getAttribute('aria-label') || '').slice(0, 60)}».`
    : '';
  return (
    `ventanas: ${dialogs.length} (${dialogs.filter(isVisible).length} visibles), ` +
    `campos de texto: ${boxes.length} (${boxes.filter(isVisible).length} visibles), editables visibles: ${editables.length}.` +
    hint
  );
}

function findPostButton(cfg, dialog) {
  for (const b of dialog.querySelectorAll('[role="button"], button')) {
    if (b.getAttribute('aria-disabled') === 'true') continue;
    if (cfg.postButtonLabels.includes(labelOf(b))) return b;
  }
  return null;
}

function dataUrlToFile({ name, type, dataUrl }) {
  const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], name, { type });
}

// Vistas previas de imágenes dentro de la ventana de publicación
function countPreviews(dialog) {
  return dialog.querySelectorAll('img[src^="blob:"], img[src^="data:"]').length;
}

function findImageInput(dialog) {
  for (const input of dialog.querySelectorAll('input[type="file"]')) {
    const accept = (input.getAttribute('accept') || '').toLowerCase();
    if (!accept || accept.includes('image')) return input;
  }
  return null;
}

function findPhotoButton(cfg, dialog) {
  for (const b of dialog.querySelectorAll('[role="button"], button')) {
    if (cfg.photoButtonLabels.includes(labelOf(b))) return b;
  }
  return null;
}

/** Adjunta las imágenes y espera a ver sus vistas previas. Devuelve cómo se adjuntaron. */
async function attachImages(cfg, dialog, images, textbox) {
  const files = images.map(dataUrlToFile);
  const target = countPreviews(dialog) + files.length;
  const makeTransfer = () => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(f);
    return dt;
  };

  // 1) El campo de archivo de la ventana (si no está, se abre con el botón «Foto/video»)
  let input = findImageInput(dialog);
  if (!input) {
    const photoBtn = findPhotoButton(cfg, dialog);
    if (photoBtn) {
      photoBtn.click();
      input = await waitFor(() => findImageInput(dialog), 8000);
    }
  }
  if (input) {
    input.files = makeTransfer().files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (await waitFor(() => countPreviews(dialog) >= target, 30000)) return 'campo de archivo';
  }

  // 2) Alternativa: pegar las imágenes en el cuadro de texto
  textbox.focus();
  textbox.dispatchEvent(new ClipboardEvent('paste', { clipboardData: makeTransfer(), bubbles: true, cancelable: true }));
  if (await waitFor(() => countPreviews(dialog) >= target, 30000)) return 'pegado';

  throw new StepError(
    'attach_images',
    `Facebook no mostró las ${files.length} imagen(es) adjuntas; no se publicó para no salir sin ellas` +
      (input ? '' : ' (no se encontró el botón de fotos)'),
  );
}

/** Fragmento del texto alrededor de la frase encontrada, como prueba para el registro. */
function snippet(text, phrase) {
  const i = text.indexOf(phrase);
  if (i < 0) return phrase;
  return text.slice(Math.max(0, i - 60), i + phrase.length + 60).trim();
}

/** Texto del aviso que contiene la frase: primero en las zonas de avisos y si no, en el elemento más cercano. */
function evidenceFor(cfg, phrase) {
  for (const el of document.querySelectorAll(cfg.selectors.notices)) {
    const t = norm(el.innerText);
    if (t.includes(phrase)) return t.slice(0, 200);
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (norm(n.textContent).includes(phrase) && n.parentElement) return norm(n.parentElement.innerText).slice(0, 200);
  }
  return phrase;
}

/** Frases de la lista que aparecen ahora y no estaban antes de publicar. */
function newPhrase(list, before, after) {
  return list.find((p) => after.includes(p) && !before.includes(p));
}

/**
 * Tras pulsar «Publicar»: espera a que se cierre la ventana (o a un error de Facebook) y luego
 * busca el aviso que confirma la publicación o que la deja pendiente de aprobación.
 */
async function verify(cfg, dialog, beforeText) {
  // 1) La ventana debe cerrarse; si Facebook muestra un error dentro, se informa
  const closeDeadline = Date.now() + 25000;
  while (Date.now() < closeDeadline) {
    if (!isVisible(dialog)) break;
    const inDialog = norm(dialog.innerText);
    const err = cfg.errorTexts.find((t) => inDialog.includes(t));
    if (err) throw new StepError('click_post', `Facebook mostró un error: «${snippet(inDialog, err)}»`);
    await sleep(500);
  }
  if (isVisible(dialog)) {
    throw new StepError('click_post', 'Facebook no confirmó la publicación (la ventana sigue abierta)');
  }

  // 2) Avisos nuevos en la página (también una ventana nueva como «Tu publicación está pendiente»)
  let found = null;
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const after = norm(document.body.innerText);
    const pending = newPhrase(cfg.pendingApprovalTexts, beforeText, after);
    if (pending) return { outcome: 'pending_approval', evidence: evidenceFor(cfg, pending) };
    const ok = newPhrase(cfg.successTexts, beforeText, after);
    if (ok && !found) {
      found = { outcome: 'published', evidence: evidenceFor(cfg, ok) };
      // A veces el aviso de «pendiente» llega justo después: se espera un poco más
      await sleep(1500);
      continue;
    }
    if (found) return found;
    await sleep(700);
  }
  return found || { outcome: 'unverified', evidence: '' };
}

/** Modo prueba: deja la ventana sin texto para no dejar un borrador a medias. */
function clearComposer(textbox) {
  try {
    textbox.focus();
    document.execCommand('selectAll', false);
    document.execCommand('delete', false);
  } catch (_) {
    /* no importa: la pestaña se cierra igualmente */
  }
}

async function publish(text, images, cfg, log, dryRun) {
  await human(1500, 3500); // dejar que cargue el feed del grupo

  const opener = await waitFor(() => findOpenComposerButton(cfg), 20000);
  if (!opener) {
    throw new StepError(
      'open_composer',
      'No se encontró el cuadro para escribir. ¿Eres miembro del grupo y estás logueado? ' +
        'Si Facebook cambió el texto del botón, corrígelo en Conexión → Textos de Facebook.',
    );
  }
  const openerText = norm(opener.innerText).slice(0, 40);
  const before = new Set(document.querySelectorAll(cfg.selectors.textbox));
  opener.click();

  const composer = await waitFor(() => findComposer(cfg, before), 15000);
  if (!composer) {
    throw new StepError(
      'open_composer',
      `Se pulsó «${openerText}» pero no apareció el campo de texto de la ventana de publicar (${composerDiagnostics(cfg)}) ` +
        'Si Facebook cambió el campo, ajusta «Cuadro de texto» en Conexión → Textos de Facebook → Selectores avanzados.',
    );
  }
  const { dialog, textbox } = composer;
  const where = dialog.getAttribute('aria-label') ? ` («${dialog.getAttribute('aria-label').slice(0, 40)}»)` : '';
  log('open_composer', 'ok', `Ventana abierta con «${openerText}»${where}`);
  textbox.focus();
  await human(500, 1200);

  // Escribir línea por línea para que Facebook registre el contenido
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    document.execCommand('insertText', false, lines[i]);
    if (i < lines.length - 1) document.execCommand('insertParagraph', false);
    await human(150, 400);
  }
  const typed = norm(textbox.innerText).length;
  if (typed === 0) throw new StepError('type_text', 'El texto no quedó escrito en el cuadro de Facebook');
  log('type_text', 'ok', `${typed} caracteres escritos`);
  await human(1500, 3000);

  if (images.length) {
    const how = await attachImages(cfg, dialog, images, textbox);
    log('attach_images', 'ok', `${images.length} imagen(es) adjuntas (${how})`);
    await human(2000, 4000);
  }

  // Con imágenes, el botón tarda más en activarse (espera a que terminen de subir)
  const postBtn = await waitFor(() => findPostButton(cfg, dialog), images.length ? 90000 : 10000);
  if (!postBtn) throw new StepError('click_post', 'No se encontró el botón Publicar (o está deshabilitado)');

  if (dryRun) {
    log('click_post', 'info', `Modo prueba: botón «${labelOf(postBtn)}» listo y activo, no se pulsó`);
    clearComposer(textbox);
    return { outcome: 'dry_run', evidence: '' };
  }

  const beforeText = norm(document.body.innerText);
  postBtn.click();
  log('click_post', 'ok', `Pulsado «${labelOf(postBtn)}»`);

  const result = await verify(cfg, dialog, beforeText);
  log(
    'confirm',
    result.outcome === 'unverified' ? 'info' : 'ok',
    result.outcome === 'pending_approval'
      ? `Pendiente de aprobación: «${result.evidence}»`
      : result.outcome === 'published'
        ? `Aviso de Facebook: «${result.evidence}»`
        : 'La ventana se cerró pero no apareció ningún aviso reconocible',
  );
  return result;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'PUBLISH') return;
  const cfg = { ...DEFAULT_CONFIG, ...(msg.config || {}) };
  cfg.selectors = { ...DEFAULT_CONFIG.selectors, ...((msg.config && msg.config.selectors) || {}) };
  // El registro viaja con la respuesta, en orden y con la hora real de cada paso
  const events = [];
  const log = (step, status, detail) => events.push({ step, status, detail, at: new Date().toISOString() });

  publish(msg.text, msg.images || [], cfg, log, msg.dryRun === true)
    .then((r) => sendResponse({ ok: true, outcome: r.outcome, evidence: r.evidence, events }))
    .catch((err) => {
      const step = err.step || 'page';
      const error = String(err.message || err);
      log(step, 'error', error);
      sendResponse({ ok: false, error, step, events });
    });
  return true; // respuesta asíncrona
});
