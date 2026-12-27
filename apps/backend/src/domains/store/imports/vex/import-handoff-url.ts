import { isImportTargetKey } from '../contracts/imports-contract';

const IMPORTER_PATH = '/admin/settings/imports';

/** A link of `buildImportHandoffUrl`: one import, or a new one, with who sends the person. */
const HANDOFF_URL = /^\/admin\/settings\/imports\/[\w%.-]+\?(?:context=[a-z_]+&)?from=vexi?(?:&conversation=\d+)?$/;
export const isImportHandoffUrl = (url: unknown): url is string => typeof url === 'string' && HANDOFF_URL.test(url);

/** Assistant the person comes from; it decides the «Volver a…» of the page. */
export type ImportHandoffFrom = 'vex' | 'vexi';

export type ImportHandoffUrlInput = {
  from: ImportHandoffFrom;
  /** Conversation the page offers to go back to. */
  conversation_id?: number | null;
} & (
  | { public_id: string; context?: undefined }
  /** Module of a new import. A key that is not a registered target is left out. */
  | { public_id?: undefined; context?: string | null }
);

/** The invoking agent comes from the server's execution context, never from the model. */
export const importHandoffFrom = (agentKey?: string | null): ImportHandoffFrom => (agentKey === 'vexi' ? 'vexi' : 'vex');

/**
 * The only builder of the links to the Importer from an assistant
 * (odd/tasks/importador-universal.md §10.4). The model copies the result; it
 * never composes a URL.
 */
export function buildImportHandoffUrl(input: ImportHandoffUrlInput): string {
  const params = new URLSearchParams();
  if (input.public_id === undefined && isImportTargetKey(input.context)) params.set('context', input.context);
  params.set('from', input.from);
  const conversation = input.conversation_id;
  if (typeof conversation === 'number' && Number.isSafeInteger(conversation) && conversation > 0) {
    params.set('conversation', String(conversation));
  }
  return `${IMPORTER_PATH}/${input.public_id === undefined ? 'new' : encodeURIComponent(input.public_id)}?${params}`;
}
