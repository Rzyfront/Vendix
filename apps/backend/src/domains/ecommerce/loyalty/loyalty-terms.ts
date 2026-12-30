/** Sube al cambiar el texto de abajo: quien tenga la página abierta lo vuelve a leer. */
const TEXT_VERSION = 1;

/** Qué texto y qué reglas aceptó la persona; cabe en `terms_version`. */
export const termsVersion = (program_version_id: number): string =>
  `${TEXT_VERSION}.${program_version_id}`;

/** §13.4 — la autorización de la tarjeta, aparte de la de promociones. */
export const termsText = (store_name: string): string[] => [
  `Autorizas a ${store_name} a usar tu nombre y tu celular para crear tu tarjeta, sumar tus sellos y entregarte tus premios.`,
  'Declaras que eres mayor de edad o que tienes autorización de tu padre, madre o acudiente.',
  'Recibir promociones es aparte y opcional. Desde tu tarjeta puedes cambiar tus respuestas o eliminarla cuando quieras, sin costo.',
];
