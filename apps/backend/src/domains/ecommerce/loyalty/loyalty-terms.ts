/** Sube al cambiar el texto de abajo: quien tenga la página abierta lo vuelve a leer. */
const TEXT_VERSION = 1;
/** La versión que además habla de Google Wallet; solo se ofrece donde está encendida. */
const GOOGLE = 'g';

/** Qué texto y qué reglas aceptó la persona; cabe en `terms_version`. */
export const termsVersion = (program_version_id: number, google = false): string =>
  `${TEXT_VERSION}${google ? GOOGLE : ''}.${program_version_id}`;

/** El texto que la persona aceptó hablaba de Google Wallet. */
export const mentionsGoogle = (terms_version: string | null): boolean =>
  terms_version?.split('.')[0].endsWith(GOOGLE) ?? false;

/** §13.4 — la autorización de la tarjeta, aparte de la de promociones. */
export const termsText = (store_name: string, google = false): string[] => [
  `Autorizas a ${store_name} a usar tu nombre y tu celular para crear tu tarjeta, sumar tus sellos y entregarte tus premios.`,
  ...(google
    ? [
        'Si guardas la tarjeta en Google Wallet, Google recibe tu nombre y la inicial de tu apellido, la tienda, tus sellos y tus premios. Nunca tu celular ni tus compras.',
      ]
    : []),
  'Declaras que eres mayor de edad o que tienes autorización de tu padre, madre o acudiente.',
  'Recibir promociones es aparte y opcional. Desde tu tarjeta puedes cambiar tus respuestas o eliminarla cuando quieras, sin costo.',
];
