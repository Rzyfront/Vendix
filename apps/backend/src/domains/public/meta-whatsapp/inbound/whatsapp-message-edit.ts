/** QUI-1517: shown when Meta reports an edit without a text we can read. */
export const UNREADABLE_EDIT_BODY = 'Mensaje editado: no se pudo leer';

const CAPTIONED_TYPES = ['image', 'video', 'document'];

/**
 * QUI-1517: Meta reports an edit as a message of its own (`type: 'edit'`) that
 * names the original (`edit.original_message_id`) and carries it whole again in
 * `edit.message`. Returns that original with its new content, or still as
 * `edit` when the new content cannot be read. A caption left empty is readable.
 */
export function asEditedOriginal(message: any): any {
  const { edit, ...envelope } = message;
  const id =
    typeof edit?.original_message_id === 'string' && edit.original_message_id
      ? edit.original_message_id
      : message.id;
  const type = edit?.message?.type;
  const content = edit?.message?.[type];
  const readable =
    type === 'text'
      ? typeof content?.body === 'string' && content.body.trim() !== ''
      : CAPTIONED_TYPES.includes(type) && !!content;
  return readable
    ? { ...envelope, id, type, [type]: content }
    : { ...envelope, id };
}
