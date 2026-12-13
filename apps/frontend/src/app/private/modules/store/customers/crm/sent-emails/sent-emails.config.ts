import type { ItemListCardConfig } from '../../../../../../shared/components';
import type { FilterConfig } from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import type { CrmEmailListItem } from '../inbox/crm-inbox.interface';
import {
  EMAIL_ORIGIN_OPTIONS,
  EMAIL_STATUS_BADGE_COLOR,
  EMAIL_STATUS_FILTER_OPTIONS,
  emailRecipientLabel,
  emailStatusMeta,
  emailSubjectLabel,
} from '../inbox/crm-inbox.utils';

/**
 * Static configuration of «Correos enviados» (QUI-1198): constants, filter
 * definitions and copy that do not depend on the component instance.
 */

export const SENT_EMAILS_PAGE_SIZE = 25;

/** Deepest page the API accepts (`MAX_EMAIL_PAGE` in `crm-emails.dto.ts`, r8 H3). */
export const SENT_EMAILS_MAX_PAGE = 1000;

/** Rows one export may hold (`MAX_EXPORT_ROWS` of the API, r6 H13). */
export const SENT_EMAILS_EXPORT_MAX = 10_000;

export const SENT_EMAILS_STATS_ERROR_TEXT = 'No se pudo cargar';

export const SENT_EMAILS_FILTERS: FilterConfig[] = [
  {
    key: 'origin',
    label: 'Origen',
    type: 'select',
    placeholder: 'Todos',
    options: EMAIL_ORIGIN_OPTIONS,
  },
  {
    key: 'status',
    label: 'Estado de entrega',
    type: 'select',
    placeholder: 'Todos',
    options: EMAIL_STATUS_FILTER_OPTIONS,
  },
  {
    key: 'date',
    label: 'Fecha de envío',
    type: 'date-range',
    startKey: 'date_from',
    endKey: 'date_to',
  },
];

/**
 * r6 H1: «Abierto» is only measured for campaigns (their pixel); SES open
 * tracking stays off because it would rewrite the HTML the customer gets
 * (plan D7, D113). With another origin selected the card says so.
 */
export function sentEmailsOpenedHint(origin: string | null | undefined): string {
  if (origin && origin !== 'campaign') return 'No se mide en este origen';
  return 'Solo campañas · toca para verlos';
}

/** Tooltip of the disabled export button, or `undefined` when it is usable. */
export function sentEmailsExportTitle(total: number): string | undefined {
  if (total === 0) return 'No hay correos para exportar';
  if (total > SENT_EMAILS_EXPORT_MAX) {
    return 'Hay más de 10.000 correos: acota las fechas o los filtros para exportar';
  }
  return undefined;
}

export function sentEmailsEmptyTitle(hasFilters: boolean): string {
  return hasFilters ? 'Sin resultados' : 'Aún no hay correos enviados';
}

export function sentEmailsEmptyDescription(hasFilters: boolean): string {
  return hasFilters
    ? 'Ningún correo coincide con los filtros o la búsqueda.'
    : 'Cuando tu tienda envíe un correo a un cliente (confirmaciones, facturas, campañas o mensajes), aparecerá aquí.';
}

/** Text helpers the card layout needs from the component (store timezone, labels). */
export interface SentEmailsCardTexts {
  originText: (item: CrmEmailListItem) => string;
  templateText: (item: CrmEmailListItem) => string;
  dateTime: (item: CrmEmailListItem) => string;
}

/** Mobile card layout of a sent email. */
export function buildSentEmailsCardConfig(texts: SentEmailsCardTexts): ItemListCardConfig {
  return {
    titleKey: 'subject',
    titleTransform: (item: CrmEmailListItem) => emailSubjectLabel(item.subject),
    subtitleKey: 'to_address',
    subtitleTransform: (item: CrmEmailListItem) => emailRecipientLabel(item),
    noteTransform: (item: CrmEmailListItem) => item.status_reason,
    avatarFallbackIcon: 'mail',
    badgeKey: 'status',
    badgeConfig: { type: 'custom', size: 'sm', colorMap: EMAIL_STATUS_BADGE_COLOR },
    badgeTransform: (value: CrmEmailListItem['status']) => emailStatusMeta(value).label,
    detailKeys: [
      {
        key: 'origin',
        label: 'Origen',
        transform: (_value: string | null, item?: CrmEmailListItem) =>
          item
            ? item.is_automatic
              ? `Automático · ${texts.originText(item)}`
              : texts.originText(item)
            : '',
        infoIconTransform: (_value: string | null, item?: CrmEmailListItem) =>
          item?.is_automatic ? 'bot' : undefined,
      },
      {
        key: 'template_key',
        label: 'Plantilla',
        transform: (_value: string | null, item?: CrmEmailListItem) =>
          (item && texts.templateText(item)) || 'Sin plantilla',
      },
    ],
    footerKey: 'created_at',
    footerLabel: 'Fecha',
    footerTransform: (_value: string, item?: CrmEmailListItem) =>
      item ? texts.dateTime(item) : '',
  };
}
