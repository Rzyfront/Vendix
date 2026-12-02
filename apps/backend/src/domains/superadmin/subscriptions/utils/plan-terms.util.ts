/**
 * Plan terms and conditions (PR A planes).
 *
 * A plan's terms are free text. Blank text means "no terms": checkout asks for
 * nothing. Every change of the text bumps `terms_version` by one so each
 * acceptance records exactly which version the buyer agreed to.
 */

/** Blank or missing text is stored as NULL ("no terms"). */
export function normalizeTermsText(text: string | null | undefined): string | null {
  if (text == null) return null;
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Terms columns for a plan update. `undefined` text keeps the stored terms and
 * version (returns `{}`); an unchanged text keeps the version; a different
 * text (including clearing it) bumps the version by one.
 */
export function resolveTermsUpdate(
  existing: { terms_text: string | null; terms_version: number },
  nextText: string | null | undefined,
): { terms_text?: string | null; terms_version?: number } {
  if (nextText === undefined) return {};
  const normalized = normalizeTermsText(nextText);
  const current = normalizeTermsText(existing.terms_text);
  if (normalized === current) return {};
  return {
    terms_text: normalized,
    terms_version: (existing.terms_version ?? 0) + 1,
  };
}

/** Terms columns for a new plan: version 1 when it has text, 0 otherwise. */
export function resolveTermsCreate(text: string | null | undefined): {
  terms_text: string | null;
  terms_version: number;
} {
  const normalized = normalizeTermsText(text);
  return { terms_text: normalized, terms_version: normalized ? 1 : 0 };
}

/**
 * Default plan terms (PR A planes, decision 3B). Applies to every plan whose
 * own `terms_text` is blank, so every checkout requires accepting terms from
 * the day this ships without a data migration. A plan's own text replaces it.
 */
export const DEFAULT_TERMS_TEXT = [
  'Términos y condiciones de la suscripción a Vendix',
  '',
  '1. Vendix es un software de gestión que se presta como servicio (SaaS). Vendix no es proveedor tecnológico de facturación electrónica ante la DIAN ni actúa como tal: la emisión, validación y transmisión de documentos electrónicos la realiza el obligado a facturar, directamente o a través del proveedor tecnológico autorizado que haya contratado.',
  '2. La información registrada en la plataforma (productos, precios, impuestos, clientes y documentos) es responsabilidad de quien la registra.',
  '3. El plan se cobra por anticipado en cada ciclo y los valores pagados no son reembolsables.',
  '4. Las funciones, límites y cuotas del plan son las publicadas al momento de la compra y pueden cambiar con aviso previo.',
  '5. Al aceptar, declaras haber leído estos términos y estar autorizado para aceptarlos en nombre de la tienda u organización.',
].join('\n');

/** Display label of the default terms; the stored version stays the plan's integer. */
export const DEFAULT_TERMS_VERSION_LABEL = 'v1-default';

export interface EffectivePlanTerms {
  /** Text the buyer must accept: the plan's own, or the default. */
  text: string;
  /** Version the commit must send back: always the plan's `terms_version`. */
  version: number;
  /** True when the plan has no own text and the default applies. */
  is_default: boolean;
  /** Human label: `v<version>` or `v1-default`. */
  version_label: string;
}

/**
 * Terms every checkout of this plan must accept. Never null: a plan without
 * its own text falls back to DEFAULT_TERMS_TEXT. The acceptance hash tells the
 * default apart from a plan's own text with the same version number.
 */
export function resolveEffectiveTerms(plan: {
  terms_text: string | null;
  terms_version: number | null;
}): EffectivePlanTerms {
  const own = normalizeTermsText(plan.terms_text);
  const version = plan.terms_version ?? 0;
  return own
    ? { text: own, version, is_default: false, version_label: `v${version}` }
    : {
        text: DEFAULT_TERMS_TEXT,
        version,
        is_default: true,
        version_label: DEFAULT_TERMS_VERSION_LABEL,
      };
}
