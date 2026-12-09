// Textos y selectores con los que la extensión reconoce la página de Facebook.
// Se guardan en la base de datos para poder corregirlos desde el panel cuando Facebook cambie algo,
// sin tocar ni recargar la extensión. Todas las comparaciones de texto son en minúsculas.
import { z } from 'zod';

const texts = z.array(z.string().trim().toLowerCase().min(1).max(120)).max(40);
const selector = z.string().trim().min(1).max(300);

export const fbConfigSchema = z.object({
  /** Botón del grupo que abre la ventana de publicar (el texto empieza por alguno) */
  openComposerTexts: texts.min(1),
  /** Texto o aria-label exacto del botón que publica */
  postButtonLabels: texts.min(1),
  /** Texto o aria-label exacto del botón para adjuntar fotos */
  photoButtonLabels: texts,
  /** Avisos que indican que la publicación quedó pendiente de aprobación del administrador */
  pendingApprovalTexts: texts,
  /** Avisos que confirman que la publicación salió */
  successTexts: texts,
  /** Avisos de error de Facebook dentro de la ventana de publicar */
  errorTexts: texts,
  selectors: z.object({
    dialog: selector,
    textbox: selector,
    /** Zonas donde Facebook muestra avisos y notificaciones emergentes */
    notices: selector,
  }),
});

export type FbConfig = z.infer<typeof fbConfigSchema>;

export const DEFAULT_FB_CONFIG: FbConfig = {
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
