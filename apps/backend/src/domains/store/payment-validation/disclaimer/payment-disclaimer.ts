/**
 * QUI-1464 — aviso de responsabilidad del asistente de pagos, aprobado por
 * Rafael el 27-dic-2026. Vive SOLO aquí: la pantalla lo recibe por el API.
 *
 * Al cambiar `title` o `body` hay que subir `version`: las tiendas con la
 * validación automática activa quedan en pausa hasta aceptar el texto nuevo.
 */
export const PAYMENT_DISCLAIMER = Object.freeze({
  version: 1,
  title: 'El asistente te ayuda a decidir.',
  body:
    'Usa inteligencia artificial y compara los datos de tu banco con los de la venta. ' +
    'La decisión final es tuya: Vendix no se hace responsable por pagos validados de forma incorrecta.',
  /** Línea corta que acompaña al puntaje: frases del mismo aviso. */
  short: 'El asistente te ayuda a decidir. La decisión final es tuya.',
  terms_path: '/legal/terminos',
});

/** El aviso completo, como se guarda al aceptarlo. */
export const PAYMENT_DISCLAIMER_TEXT = `${PAYMENT_DISCLAIMER.title} ${PAYMENT_DISCLAIMER.body}`;
