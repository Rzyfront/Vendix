import {
  WA_TEMPLATE_FORMAT_LABEL,
  WA_TEMPLATE_HEADER_FORMAT_LABEL,
  WA_TEMPLATE_LIMITS,
  type WaTemplateBindings,
  type WaTemplateDesign,
  type WaTemplateFormat,
  type WaTemplateHeaderFormat,
} from '../../../../../../shared/constants/whatsapp-templates';
import type { ButtonType } from '../../../customers/crm/whatsapp-templates/whatsapp-template-drafts';

/** Media header formats (everything but TEXT). */
export type MediaFormat = Exclude<WaTemplateHeaderFormat, 'TEXT'>;
export type HeaderKind = 'NONE' | WaTemplateHeaderFormat;
/** Text fields a variable of the panel can go into. */
export type VariableField = 'body' | 'header';

/** Reads the error of a form field (`undefined` when it has none). */
export type FieldErrorFn = (field: string) => string | undefined;

export const HEADER_KIND_OPTIONS: { value: HeaderKind; label: string }[] = [
  { value: 'NONE', label: 'Ninguno' },
  { value: 'TEXT', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.TEXT },
  { value: 'IMAGE', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.IMAGE },
  { value: 'VIDEO', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.VIDEO },
  { value: 'DOCUMENT', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.DOCUMENT },
];

/** A limited-time offer only admits an image or a video as header. */
export const OFFER_HEADER_KINDS: HeaderKind[] = ['NONE', 'IMAGE', 'VIDEO'];

export const FORMAT_OPTIONS: { value: WaTemplateFormat; label: string }[] = (
  ['STANDARD', 'CAROUSEL', 'LIMITED_TIME_OFFER'] as const
).map((value) => ({ value, label: WA_TEMPLATE_FORMAT_LABEL[value] }));

export const DEFAULT_AUTH_BUTTON = 'Copiar código';

export const BUTTON_TYPE_OPTIONS: { value: ButtonType; label: string }[] = [
  { value: 'QUICK_REPLY', label: 'Respuesta rápida' },
  { value: 'URL', label: 'Enlace' },
  { value: 'PHONE_NUMBER', label: 'Llamar' },
  { value: 'COPY_CODE', label: 'Copiar código' },
];

/** Meta limits per button type: how many of each may exist. */
export const BUTTON_TYPE_MAX: Partial<Record<ButtonType, number>> = {
  URL: WA_TEMPLATE_LIMITS.URL_BUTTONS_MAX,
  PHONE_NUMBER: WA_TEMPLATE_LIMITS.PHONE_BUTTONS_MAX,
  COPY_CODE: WA_TEMPLATE_LIMITS.COPY_CODE_BUTTONS_MAX,
};

/**
 * Business data bound to each Meta parameter, with the field names the API
 * answers in its 422 (`variable_bindings.body.0`…), so the live check and the
 * save point to the same selector.
 */
export function waTemplateBindingFields(bindings: WaTemplateBindings): { field: string; token: string }[] {
  return [
    { field: 'variable_bindings.header', token: bindings.header },
    ...bindings.body.map((token, i) => ({ field: `variable_bindings.body.${i}`, token })),
    ...bindings.buttons.map((token, i) => ({ field: `variable_bindings.buttons.${i}`, token })),
    ...(bindings.cards ?? []).flatMap((card, c) => [
      ...card.body.map((token, i) => ({ field: `variable_bindings.cards.${c}.body.${i}`, token })),
      ...card.buttons.map((token, i) => ({ field: `variable_bindings.cards.${c}.buttons.${i}`, token })),
    ]),
  ].filter(({ token }) => token !== '');
}

/** A space between an inserted `{{n}}` and the word that follows it (not before punctuation). */
export function spaceBefore(after: string): string {
  return after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '';
}

/** Spanish name of each binding field, for the list of invalid variables of the panel. */
export function bindingFieldLabel(field: string): string {
  const parts = field.replace('variable_bindings.', '').split('.');
  const n = (value: string) => Number(value) + 1;
  if (parts[0] === 'header') return 'Dato de la variable del encabezado';
  if (parts[0] === 'body') return `Dato de {{${n(parts[1])}}} del cuerpo`;
  if (parts[0] === 'buttons') return `Dato del botón ${n(parts[1])}`;
  if (parts[0] === 'cards' && parts[2] === 'body') return `Tarjeta ${n(parts[1])} · dato de {{${n(parts[3])}}}`;
  if (parts[0] === 'cards') return `Tarjeta ${n(parts[1])} · dato del botón ${n(parts[3])}`;
  return field;
}

/** Design to store: a media header carries Meta's handle and the S3 key, never the signed URL. */
export function savedWaDesign(design: WaTemplateDesign): WaTemplateDesign {
  const header = design.header;
  const withoutUrl = <T extends { media_url?: string }>({ media_url: _url, ...rest }: T) => rest;
  const saved = header && header.format && header.format !== 'TEXT' ? { ...design, header: withoutUrl(header) } : design;
  if (saved.carousel) {
    return {
      ...saved,
      carousel: { cards: saved.carousel.cards.map((card) => ({ ...card, header: withoutUrl(card.header) })) },
    };
  }
  return saved;
}
