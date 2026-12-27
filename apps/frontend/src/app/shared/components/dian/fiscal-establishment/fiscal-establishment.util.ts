import type {
  EstablishmentDocument,
  EstablishmentNumbering,
  FiscalDocumentAxis,
  FiscalDocumentNextStep,
  FiscalDocumentStatus,
  FiscalEstablishment,
} from '../../../services/dian';
import { formatDateOnlyUTC } from '../../../utils/date.util';
import type { BadgeVariant } from '../../badge/badge.component';

export const FISCAL_AXIS_LABELS: Readonly<Record<FiscalDocumentAxis, string>> = {
  invoicing: 'Factura electrónica',
  support_document: 'Documento soporte',
  payroll: 'Nómina electrónica',
};

const STATUS: Readonly<
  Record<FiscalDocumentStatus['status'], { label: string; variant: BadgeVariant }>
> = {
  not_configured: { label: 'Sin configurar', variant: 'neutral' },
  testing: { label: 'En pruebas', variant: 'warning' },
  enabled: { label: 'Habilitado', variant: 'success' },
  attention: { label: 'Necesita revisión', variant: 'error' },
};

const NEXT_STEP: Readonly<Record<FiscalDocumentNextStep, string>> = {
  start: 'Empieza la activación.',
  upload_certificate: 'Sube el certificado de firma.',
  renew_certificate: 'Tu certificado de firma venció. Sube uno vigente.',
  run_tests: 'Haz las pruebas de la DIAN.',
  finish_tests: 'Termina las pruebas de la DIAN.',
  go_live: 'Pruebas aprobadas. Actívalo para emitir de verdad.',
  review: 'La DIAN lo suspendió o venció. Revisa su configuración.',
};

export function fiscalStatusView(document: FiscalDocumentStatus): {
  label: string;
  variant: BadgeVariant;
  next: string;
} {
  return {
    ...STATUS[document.status],
    next: document.next_step
      ? NEXT_STEP[document.next_step]
      : 'Todo listo para emitir.',
  };
}

const number = (value: number): string => value.toLocaleString('es-CO');

/** «NTE · del 1 al 1.000 · siguiente 41 · vence 31/12/2027». */
export function numberingLine(numbering: EstablishmentNumbering): string {
  return [
    numbering.prefix,
    `del ${number(numbering.range_from)} al ${number(numbering.range_to)}`,
    numbering.next_number > numbering.range_to
      ? null
      : `siguiente ${number(numbering.next_number)}`,
    `vence ${formatDateOnlyUTC(numbering.valid_to)}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Qué le falta a la tienda para emitir ese documento; `null` = nada. */
export function missingFor(
  document: EstablishmentDocument,
  organization: readonly FiscalDocumentStatus[],
): string | null {
  switch (document.state) {
    case 'missing':
      return 'Le falta su numeración.';
    case 'unassigned':
      return 'Hay una numeración sin tienda. Asígnala a la que la va a usar.';
    case 'expired':
      return 'Su numeración venció. Necesita una nueva.';
    case 'exhausted':
      return 'Su numeración se acabó. Necesita una nueva.';
    case 'test':
      return 'Está usando la numeración de pruebas de la DIAN. Le falta la definitiva.';
    case 'invalid_key':
      return 'Su numeración no tiene bien la clave técnica. Tráela otra vez de la DIAN o corrígela.';
    default: {
      const enabled =
        organization.find((item) => item.axis === document.axis)?.status ===
        'enabled';
      return enabled
        ? null
        : `${FISCAL_AXIS_LABELS[document.axis]}: la organización todavía no termina de activarlo.`;
    }
  }
}

/** ¿Hay que asignarle numeración (y no solo esperar a la organización)? */
export function needsNumbering(document: EstablishmentDocument): boolean {
  return document.state !== 'ready';
}

export function addressLine(establishment: FiscalEstablishment): string {
  if (establishment.address) return establishment.address;
  return establishment.unrecognized_city
    ? `No reconocemos la ciudad «${establishment.unrecognized_city}»: la factura saldrá con la dirección de la organización. Escribe la ciudad y su departamento con el nombre completo.`
    : 'Dirección incompleta: la factura saldrá con la de la organización.';
}
