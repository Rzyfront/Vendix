import type { OpenAPIObject } from '@nestjs/swagger';

/** Only these `/v1` routes are documented; Flujos and internal routes are not. */
export const API_V1_FISCAL_PATH_PREFIXES = [
  '/v1/invoices',
  '/v1/credit-notes',
  '/v1/debit-notes',
  '/v1/payroll-documents',
  '/v1/support-documents',
  '/v1/support-adjustment-notes',
  '/v1/received-invoices',
  '/v1/webhooks',
] as const;

export const API_V1_FISCAL_TAGS = [
  'Facturas',
  'Notas crédito',
  'Notas débito',
  'Nómina electrónica',
  'Documentos soporte',
  'Notas de ajuste',
  'Eventos RADIAN',
  'Facturas recibidas',
  'Webhooks',
] as const;

/** Keeps only the fiscal document routes (and their webhooks) and their tags. */
export function filterFiscalDocument(doc: OpenAPIObject): OpenAPIObject {
  const paths = Object.fromEntries(
    Object.entries(doc.paths ?? {}).filter(([path]) =>
      API_V1_FISCAL_PATH_PREFIXES.some(
        (prefix) => path === prefix || path.startsWith(`${prefix}/`),
      ),
    ),
  );
  const tags = (doc.tags ?? []).filter((t) =>
    (API_V1_FISCAL_TAGS as readonly string[]).includes(t.name),
  );
  return { ...doc, paths, tags };
}
