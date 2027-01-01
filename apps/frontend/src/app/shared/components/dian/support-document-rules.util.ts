/**
 * Reglas de la DIAN para el documento soporte (`DS…`) y su nota de ajuste
 * (`NS…`) en lenguaje claro y con lo que hay que corregir. Las dos tablas del
 * anexo comparten el resto del código, salvo las pocas que se aclaran abajo.
 */
const NUMBERING = 'Corrígela en Resoluciones y vuelve a enviar.';
/** El documento ya tomó número: estos datos de su resolución no se pueden editar. */
const NEW_NUMBERING =
  'Ese dato ya no se puede cambiar: crea la resolución correcta, anula este documento y vuelve a hacerlo.';
/** El número de autorización queda fijo en tiendas; en Super Admin se edita. */
const AUTHORIZATION =
  'Corrígelo en Resoluciones y vuelve a enviar. Si no te deja cambiarlo, crea la resolución correcta, anula este documento y vuelve a hacerlo.';
const SUPPLIER = 'Corrige los datos del proveedor y vuelve a enviar.';
const BUILT_BY_VENDIX =
  'Este dato lo arma Vendix, no tienes que corregir nada. Vuelve a enviarlo; si se repite, escríbele a soporte.';

const MUNICIPALITY = `La ciudad o el departamento del proveedor no es válido. ${SUPPLIER}`;
const COUNTRY = `El país del proveedor no es válido. ${SUPPLIER}`;
const VERIFICATION_DIGIT = `El dígito de verificación del NIT del proveedor falta o no es correcto. ${SUPPLIER}`;

const RULES: Record<string, string> = {
  AB05: `El número de autorización de la resolución no es el que tiene la DIAN. ${AUTHORIZATION}`,
  AB07: `La fecha de inicio de la resolución no es la que tiene la DIAN o es posterior a la del documento. ${NUMBERING}`,
  AB08: `La fecha de vencimiento de la resolución no es la que tiene la DIAN o ya pasó en la fecha del documento. ${NUMBERING}`,
  AB10: `El prefijo de la resolución no es el que tiene la DIAN. ${NEW_NUMBERING}`,
  AB11: `El número inicial de la resolución no es el autorizado por la DIAN. ${NEW_NUMBERING}`,
  AB12: `El número final de la resolución no es el autorizado por la DIAN. ${NUMBERING}`,
  AD03: `El nombre del tipo de documento no es el que exige la DIAN. ${BUILT_BY_VENDIX}`,
  AZ12: `Falta la clasificación de los ítems. ${BUILT_BY_VENDIX}`,
  AZ13: `Falta la clasificación de los ítems. ${BUILT_BY_VENDIX}`,
  AJ08: `La dirección del proveedor está incompleta: revisa ciudad, dirección y código postal. ${SUPPLIER}`,
  AJ09: MUNICIPALITY,
  AJ10: MUNICIPALITY,
  AJ11: MUNICIPALITY,
  AJ12: MUNICIPALITY,
  AJ16: COUNTRY,
  AJ17: COUNTRY,
  AJ73: `El código postal del proveedor no es válido: en Colombia tiene 6 dígitos. ${SUPPLIER}`,
  AJ24: VERIFICATION_DIGIT,
  AJ25: `El tipo de documento del proveedor no es válido. A un residente en Colombia la DIAN solo le acepta NIT. ${SUPPLIER}`,
};

/** Explicación de una regla por su código, o `null` si no la conocemos. */
export function explainSupportRule(
  code: string | null | undefined,
): string | null {
  // «DASJ08b» es una errata del propio anexo.
  const match = /^(?:DS|NS)([A-Z]{2}\d{2})[a-z]?$/i.exec(
    (code ?? '').trim().replace(/^DASJ/i, 'DSAJ'),
  );
  return match ? (RULES[match[1].toUpperCase()] ?? null) : null;
}

/**
 * Motivos del rechazo guardado como texto («… rechazado: Regla X: …; Regla
 * Y: …»), uno por línea y sin repetir. El código queda al final para soporte. Un
 * texto sin reglas conocidas vuelve igual.
 */
export function supportRejectionReasons(
  message: string | null | undefined,
): string[] {
  const text = message?.trim();
  if (!text) return [];
  const rules = [
    ...text.matchAll(
      /Regla\s+(\w+):\s*(.*?)(?=;\s*(?:Regla|Notificación)\s+\w+:|$)/gs,
    ),
  ].map(([, code, dian]) => ({
    code,
    dian: dian.trim(),
    clear: explainSupportRule(code),
  }));
  if (!rules.some((rule) => rule.clear)) return [text];
  const codes = new Map<string, string[]>();
  for (const { code, dian, clear } of rules) {
    const reason = clear ?? dian;
    codes.set(reason, [...(codes.get(reason) ?? []), code]);
  }
  return [...codes].map(([reason, list]) => `${reason} (${list.join(', ')})`);
}
