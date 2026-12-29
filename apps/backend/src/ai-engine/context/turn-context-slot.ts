import type { AIMessage } from '../interfaces/ai-provider.interface';

/**
 * QUI-1474. Providers charge the repeated BEGINNING of a request at a fraction
 * of the price, and one different character makes everything after it cost full
 * price. The clock lives at the top of the stored system prompt, so every
 * message paid its instructions again. The agent leaves a slot right before
 * what the person wrote and the engine moves there what changes per message.
 *
 * Only placeholders the stored prompt really uses are moved: the operator still
 * owns the prompt, and nothing is sent that it did not ask for.
 */
const LATE_VARIABLES: Readonly<Record<string, string>> = {
  current_datetime: 'Fecha y hora actual',
  turn_attachments: 'Archivos de este mensaje',
  vex_blocks: 'Bloques de esta conversación',
};
const TITLE = 'Datos de este momento';
const POINTER = `Está en el mensaje «${TITLE}», justo antes de lo que pide la persona.`;

/** Marker the agent loop pushes; the engine fills it or takes it out. */
export function turnContextSlot(): AIMessage {
  return { role: 'system', content: '', turn_context_slot: true };
}

/**
 * Variables for the system prompt and messages ready to send. Without a slot
 * both come back untouched.
 */
export function fillTurnContext(
  systemPrompt: string | null | undefined,
  variables: Record<string, string> | undefined,
  messages: AIMessage[],
): { variables: Record<string, string> | undefined; messages: AIMessage[] } {
  if (!messages.some((m) => m.turn_context_slot))
    return { variables, messages };
  const late = Object.keys(LATE_VARIABLES).filter(
    (key) => !!variables?.[key] && !!systemPrompt?.includes(`{{${key}}}`),
  );
  const content = [
    `${TITLE}:`,
    ...late.map((key) => `${LATE_VARIABLES[key]}:\n${variables![key]}`),
  ].join('\n');
  return {
    variables: late.length
      ? {
          ...variables,
          ...Object.fromEntries(late.map((key) => [key, POINTER])),
        }
      : variables,
    messages: messages.flatMap((message) => {
      if (!message.turn_context_slot) return [message];
      return late.length ? [{ role: 'system' as const, content }] : [];
    }),
  };
}
