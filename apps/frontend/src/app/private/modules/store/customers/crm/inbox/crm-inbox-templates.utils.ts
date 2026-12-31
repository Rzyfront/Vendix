import {
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_LANGUAGES,
  WaTemplateDesign,
} from '../../../../../../shared/constants/whatsapp-templates';
import { parseWaFormatting } from '../../../settings/templates/whatsapp/lib/whatsapp-text-format';
import { CrmInboxTemplate, CrmTemplateInput } from './crm-inbox.interface';
import { fold } from './crm-quick-replies.utils';

/** Values typed for a template, by field key. */
export type TemplateValues = Readonly<Record<string, string>>;

const EXCERPT_LENGTH = 160;

/** What the list of templates shows of each one, next to its miniature. */
export interface TemplateCard {
  id: number;
  name: string;
  /** Category and language. */
  detail: string;
  excerpt: string;
  design: WaTemplateDesign;
}

export function templateLanguageLabel(code: string): string {
  return WA_TEMPLATE_LANGUAGES.find((language) => language.code === code)?.label ?? code;
}

/** Name, category, language and an excerpt of the message. */
export function templateCard(template: CrmInboxTemplate): TemplateCard {
  const text = parseWaFormatting(template.design.body.text)
    .map((segment) => segment.text)
    .join('')
    .replace(/\{\{\s*\d+\s*\}\}/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
  const category = WA_TEMPLATE_CATEGORY_LABEL[template.category] ?? template.category;
  return {
    id: template.id,
    name: template.name,
    detail: `${category} · ${templateLanguageLabel(template.language)}`,
    excerpt: text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH).trimEnd()}…` : text,
    design: template.design,
  };
}

/** Every word typed must be in the name or in the text (accents do not matter). */
export function filterTemplates(templates: CrmInboxTemplate[], query: string): CrmInboxTemplate[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return templates;
  return templates.filter((template) => {
    const { design } = template;
    const haystack = fold(
      [
        template.name,
        template.name.replace(/_/g, ' '),
        design.header?.text,
        design.body.text,
        design.footer?.text,
        ...(design.carousel?.cards ?? []).map((card) => card.body.text),
      ].join(' '),
    );
    return words.every((word) => haystack.includes(word));
  });
}

/** The design with the typed values as its examples: what the shared preview draws. */
export function designWithValues(template: CrmInboxTemplate, values: TemplateValues): WaTemplateDesign {
  const { design } = template;
  const body = (prefix: string, original: { text: string; examples: string[] }) => ({
    ...original,
    examples: template.fields
      .filter((field) => field.key.startsWith(prefix))
      .map((field) => (values[field.key] ?? '').trim()),
  });
  return {
    ...design,
    header: design.header ? { ...design.header, example: (values['header'] ?? '').trim() } : null,
    body: body('body.', design.body),
    ...(design.carousel
      ? {
          carousel: {
            cards: design.carousel.cards.map((card, i) => ({
              ...card,
              body: body(`card.${i}.body.`, card.body),
            })),
          },
        }
      : {}),
  };
}

export function templateInput(template: CrmInboxTemplate, values: TemplateValues): CrmTemplateInput {
  const filled = template.fields.map(({ key }) => ({ key, value: (values[key] ?? '').trim() }));
  const parameters = filled.filter(({ key }) => !key.startsWith('body.'));
  return {
    name: template.name,
    language: template.language,
    variables: filled.filter(({ key }) => key.startsWith('body.')).map(({ value }) => value),
    ...(parameters.length ? { parameters } : {}),
  };
}
