import {
  WA_TEMPLATE_TOKENS,
  WA_TEMPLATE_TOKEN_GROUP_LABEL,
  WaTemplateButton,
  waTemplateVariables,
} from '../../../../../../../shared/constants/whatsapp-templates';

/** Fixed text first, then every token ordered by data group («Cliente · Nombre»). */
export const WA_BINDING_OPTIONS = [
  { value: '', label: 'Texto fijo (usa el ejemplo)' },
  ...WA_TEMPLATE_TOKENS.map((t) => ({
    value: t.token,
    label: `${WA_TEMPLATE_TOKEN_GROUP_LABEL[t.group]} · ${t.label}`,
  })),
];

/** Editable shapes shared by the template editor and its carousel cards. */
export type ButtonType = WaTemplateButton['type'];

/** Editable form shape of one button; only the fields of its type are sent. */
export interface ButtonDraft {
  type: ButtonType;
  text: string;
  url: string;
  example: string;
  phone_number: string;
}

/** Media already uploaded (Meta handle + S3 key + preview URL). */
export interface MediaDraft {
  media_handle: string;
  media_key: string;
  media_url: string;
  filename: string;
}

/** One card of a carousel as the form edits it. */
export interface CarouselCardDraft {
  media: MediaDraft | null;
  text: string;
  examples: string[];
  /** Token of each body variable (`''` = fixed text, uses the example). */
  bindings: string[];
  buttons: ButtonDraft[];
  /** Token of the `{{1}}` of each link button, by button. */
  button_bindings: string[];
}

export const emptyButton = (type: ButtonType = 'QUICK_REPLY'): ButtonDraft => ({
  type,
  text: '',
  url: '',
  example: '',
  phone_number: '',
});

export function toWaButton(draft: ButtonDraft): WaTemplateButton {
  switch (draft.type) {
    case 'URL':
      return {
        type: 'URL',
        text: draft.text,
        url: draft.url,
        ...(waTemplateVariables(draft.url).length ? { example: draft.example } : {}),
      };
    case 'PHONE_NUMBER':
      return { type: 'PHONE_NUMBER', text: draft.text, phone_number: draft.phone_number };
    case 'COPY_CODE':
      return { type: 'COPY_CODE', example: draft.example };
    default:
      return { type: 'QUICK_REPLY', text: draft.text };
  }
}

export function fromWaButton(button: WaTemplateButton): ButtonDraft {
  return {
    ...emptyButton(button.type),
    text: 'text' in button ? button.text : '',
    url: button.type === 'URL' ? button.url : '',
    example: button.type === 'URL' || button.type === 'COPY_CODE' ? (button.example ?? '') : '',
    phone_number: button.type === 'PHONE_NUMBER' ? button.phone_number : '',
  };
}

/** A new card with the button layout every card of the carousel shares. */
export function emptyCard(buttonTypes: ButtonType[]): CarouselCardDraft {
  return {
    media: null,
    text: '',
    examples: [],
    bindings: [],
    buttons: buttonTypes.map((type) => emptyButton(type)),
    button_bindings: [],
  };
}

export function withAt(list: string[], index: number, value: string): string[] {
  const next = [...list];
  while (next.length <= index) next.push('');
  next[index] = value;
  return next;
}
