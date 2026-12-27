/**
 * QUI-1447 · Ilustraciones del paso a paso, dibujadas en código con datos
 * inventados. Nunca capturas reales. Para cambiar una sin publicar versión se
 * sube un archivo con su nombre (ver `PaymentBankGuideService` en el backend).
 */
export type SceneItem = { text: string; hl?: boolean } & (
  | { kind: 'title' | 'text' | 'button' }
  | { kind: 'field'; value: string }
  | { kind: 'radio' | 'check' | 'toggle'; on?: boolean }
);

export interface GuideScene {
  frame: 'browser' | 'phone';
  alt: string;
  bar: string;
  items: SceneItem[];
}

const ADDRESS = 'pagos-ejemplo@…';

export const GUIDE_SCENES = {
  'bank-alerts-app': {
    frame: 'phone',
    alt: 'Ilustración de la app del banco con la opción de alertas y notificaciones resaltada',
    bar: 'App de tu banco',
    items: [
      { kind: 'title', text: 'Seguridad' },
      { kind: 'text', text: 'Cambiar clave' },
      { kind: 'button', text: 'Alertas y notificaciones', hl: true },
      { kind: 'text', text: 'Mis datos' },
    ],
  },
  'bank-alerts-web': {
    frame: 'browser',
    alt: 'Ilustración de la página del banco con el correo escrito y las alertas de dinero recibido encendidas',
    bar: 'Página de tu banco',
    items: [
      { kind: 'title', text: 'Alertas y notificaciones' },
      { kind: 'field', text: 'Correo', value: 'pagos@mitienda.example', hl: true },
      { kind: 'toggle', text: 'Transferencias recibidas', on: true, hl: true },
    ],
  },
  'bank-mail': {
    frame: 'browser',
    alt: 'Ilustración de la bandeja de entrada con un aviso del banco de una transferencia recibida',
    bar: 'Tu correo · Recibidos',
    items: [
      { kind: 'text', text: 'Proveedor · Cotización' },
      { kind: 'button', text: 'Tu banco · Recibiste $ 1.000', hl: true },
      { kind: 'text', text: 'Boletín · Novedades' },
    ],
  },
  'nequi-profile': {
    frame: 'phone',
    alt: 'Ilustración del perfil de Nequi con el correo electrónico resaltado',
    bar: 'Nequi',
    items: [
      { kind: 'title', text: 'Tus datos' },
      { kind: 'text', text: 'Celular 300 000 0000' },
      { kind: 'field', text: 'Correo', value: 'tienda@…', hl: true },
    ],
  },
  'gmail-settings': {
    frame: 'browser',
    alt: 'Ilustración de Gmail en el computador con la configuración abierta en la pestaña Reenvío y correo POP/IMAP',
    bar: 'Gmail · Configuración',
    items: [
      { kind: 'text', text: 'General' },
      { kind: 'text', text: 'Filtros y direcciones bloqueadas' },
      { kind: 'button', text: 'Reenvío y correo POP/IMAP', hl: true },
    ],
  },
  'gmail-forwarding': {
    frame: 'browser',
    alt: 'Ilustración de Gmail al agregar la dirección de Vendix como dirección de reenvío',
    bar: 'Gmail · Reenvío y correo POP/IMAP',
    items: [
      { kind: 'button', text: 'Agregar una dirección de reenvío', hl: true },
      { kind: 'field', text: 'Dirección', value: ADDRESS, hl: true },
      { kind: 'button', text: 'Siguiente' },
    ],
  },
  'gmail-code': {
    frame: 'browser',
    alt: 'Ilustración de Gmail con el campo del código de confirmación y el botón Verificar',
    bar: 'Gmail · Reenvío y correo POP/IMAP',
    items: [
      { kind: 'text', text: `Verificar ${ADDRESS}` },
      { kind: 'field', text: 'Código', value: '000000000', hl: true },
      { kind: 'button', text: 'Verificar', hl: true },
    ],
  },
  'gmail-disabled': {
    frame: 'browser',
    alt: 'Ilustración de Gmail con la opción Inhabilitar el reenvío elegida',
    bar: 'Gmail · Reenvío y correo POP/IMAP',
    items: [
      { kind: 'radio', text: 'Inhabilitar el reenvío', on: true, hl: true },
      { kind: 'radio', text: 'Reenviar una copia de los correos…' },
      { kind: 'button', text: 'Guardar cambios', hl: true },
    ],
  },
  'gmail-filter': {
    frame: 'browser',
    alt: 'Ilustración de las opciones de búsqueda de Gmail con el remitente del banco en el campo De',
    bar: 'Gmail · Opciones de búsqueda',
    items: [
      { kind: 'field', text: 'De', value: 'avisos-de-tu-banco.example', hl: true },
      { kind: 'field', text: 'Para', value: '' },
      { kind: 'button', text: 'Crear filtro', hl: true },
    ],
  },
  'gmail-filter-forward': {
    frame: 'browser',
    alt: 'Ilustración del filtro de Gmail con Reenviarlo a marcado y la dirección de Vendix elegida',
    bar: 'Gmail · Crear filtro',
    items: [
      { kind: 'check', text: 'Omitir Recibidos' },
      { kind: 'check', text: `Reenviarlo a ${ADDRESS}`, on: true, hl: true },
      { kind: 'button', text: 'Crear filtro', hl: true },
    ],
  },
  'outlook-rules': {
    frame: 'browser',
    alt: 'Ilustración de Outlook con la sección Reglas y el botón Agregar nueva regla',
    bar: 'Outlook · Configuración · Correo',
    items: [
      { kind: 'text', text: 'Redactar y responder' },
      { kind: 'title', text: 'Reglas' },
      { kind: 'button', text: 'Agregar nueva regla', hl: true },
    ],
  },
  'outlook-condition': {
    frame: 'browser',
    alt: 'Ilustración de una regla de Outlook con el remitente del banco como condición',
    bar: 'Outlook · Nueva regla',
    items: [
      { kind: 'field', text: 'Nombre', value: 'Avisos del banco' },
      { kind: 'title', text: 'Agregar una condición' },
      { kind: 'field', text: 'Remitente', value: 'avisos-de-tu-banco.example', hl: true },
    ],
  },
  'outlook-redirect': {
    frame: 'browser',
    alt: 'Ilustración de una regla de Outlook con la acción Redirigir a y la dirección de Vendix',
    bar: 'Outlook · Nueva regla',
    items: [
      { kind: 'title', text: 'Agregar una acción' },
      { kind: 'field', text: 'Redirigir a', value: ADDRESS, hl: true },
      { kind: 'button', text: 'Guardar', hl: true },
    ],
  },
} satisfies Record<string, GuideScene>;

export type GuideImageSlug = keyof typeof GUIDE_SCENES;
