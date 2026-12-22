import {
  WA_TEMPLATE_TOKEN_GROUP_LABEL,
  WaTemplateSendParameters,
  buildWaTemplateSendParameters,
  fromWaTemplateComponents,
  normalizeWaTemplateBindings,
  waTemplateSendBlocker,
  waTemplateToken,
} from '../templates/whatsapp-templates';
import { waTemplateStoredFiles } from '../../../template-flows/carousel-media';

/**
 * QUI-1337 · One value a person fills before sending a template from the inbox.
 * `key`: `header`, `body.0`, `button.1`, `card.0.body.0` or `card.0.button.1`.
 */
export interface InboxTemplateField {
  key: string;
  label: string;
  /** Example approved by Meta; only a hint, never sent by itself. */
  example: string;
  /** Business data bound to the variable; `''` when there is none. */
  token: string;
  /** The template says «fixed text»: its example is the value to send. */
  fixed: boolean;
}

/** Vendix fills numbered variables (`{{1}}`); Meta also admits named ones. */
const NAMED_VARIABLE = /\{\{\s*[a-z_]/i;

/** Why the inbox cannot send this template, or `null`. */
export function inboxTemplateBlocker(components: unknown, headerMedia: unknown): string | null {
  if (NAMED_VARIABLE.test(JSON.stringify(components ?? []))) {
    return 'Usa variables con nombre, que Vendix no envía.';
  }
  return waTemplateSendBlocker(components, waTemplateStoredFiles(headerMedia));
}

/** Every variable of the template, in the order the customer reads them. */
export function inboxTemplateFields(components: unknown, rawBindings: unknown): InboxTemplateField[] {
  const bindings = normalizeWaTemplateBindings(rawBindings);
  // Without bindings each parameter comes back as its example ('-' = none).
  const params = buildWaTemplateSendParameters(components, null, () => null);
  const design = fromWaTemplateComponents({ name: '', language: '', category: 'MARKETING' }, components);
  const fields: InboxTemplateField[] = [];
  const add = (key: string, label: string, example: string, token: string | undefined) => {
    const known = token ? waTemplateToken(token) : undefined;
    const data = known ? ` · ${WA_TEMPLATE_TOKEN_GROUP_LABEL[known.group]}: ${known.label}` : '';
    fields.push({
      key,
      label: `${label}${data}`,
      example: example === '-' ? '' : example,
      token: token ?? '',
      // Templates synced from Meta have no binding at all: their example
      // («María») is not a value to send to somebody else.
      fixed: token === '',
    });
  };
  const buttonLabel = (button: { type?: string; text?: string } | undefined, subType: string) =>
    subType === 'copy_code' ? 'Código para copiar' : `Final del enlace «${button?.text ?? 'Botón'}»`;

  if (params.header_text !== null) {
    // Without a stored header binding nobody said it is fixed text.
    const bound = !!rawBindings && typeof rawBindings === 'object' && 'header' in rawBindings;
    add('header', 'Encabezado', params.header_text, bound ? bindings.header : undefined);
  }
  params.body.forEach((example, i) => add(`body.${i}`, `Variable ${i + 1}`, example, bindings.body[i]));
  for (const button of params.buttons) {
    const source = design.buttons[button.index] as { type?: string; text?: string } | undefined;
    add(`button.${button.index}`, buttonLabel(source, button.sub_type), button.value, bindings.buttons[button.index]);
  }
  params.carousel?.forEach((card, c) => {
    const bound = bindings.cards?.[c];
    card.body.forEach((example, i) =>
      add(`card.${c}.body.${i}`, `Tarjeta ${c + 1}, variable ${i + 1}`, example, bound?.body[i]),
    );
    for (const button of card.buttons.filter((b) => b.sub_type === 'url')) {
      const source = design.carousel?.cards[c]?.buttons[button.index];
      add(
        `card.${c}.button.${button.index}`,
        `Tarjeta ${c + 1}, ${buttonLabel(source, 'url').toLowerCase()}`,
        button.value,
        bound?.buttons[button.index],
      );
    }
  });
  return fields;
}

/** Meta rejects line breaks, tabs and long runs of spaces inside a variable. */
export function cleanTemplateValue(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * What Meta needs with the values the person wrote. `missing` names the fields
 * left empty: nothing falls back to the example, so the caller must refuse.
 */
export function fillInboxTemplate(
  components: unknown,
  bindings: unknown,
  values: ReadonlyMap<string, string>,
): { params: WaTemplateSendParameters; missing: string[] } {
  const missing = inboxTemplateFields(components, bindings)
    .filter((field) => !values.get(field.key))
    .map((field) => field.label);
  const params = buildWaTemplateSendParameters(components, bindings, () => null);
  const valueOf = (key: string, current: string) => values.get(key) ?? current;
  if (params.header_text !== null) params.header_text = valueOf('header', params.header_text);
  params.body = params.body.map((value, i) => valueOf(`body.${i}`, value));
  params.buttons = params.buttons.map((b) => ({ ...b, value: valueOf(`button.${b.index}`, b.value) }));
  params.carousel = params.carousel?.map((card, c) => ({
    ...card,
    body: card.body.map((value, i) => valueOf(`card.${c}.body.${i}`, value)),
    buttons: card.buttons.map((b) =>
      b.sub_type === 'url' ? { ...b, value: valueOf(`card.${c}.button.${b.index}`, b.value) } : b,
    ),
  }));
  return { params, missing };
}
