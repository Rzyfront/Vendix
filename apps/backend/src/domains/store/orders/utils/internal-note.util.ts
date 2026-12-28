import { humanizeInternalNotes } from '../order-history/order-audit-diff.util';

interface NotesEnvelope {
  notes?: unknown;
  _flow_metadata?: { original_notes?: unknown } & Record<string, unknown>;
  [key: string]: unknown;
}

const asText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

/** `null` = texto plano escrito a mano (o vacío), no el sobre del flujo. */
function parseEnvelope(raw: string | null | undefined): NotesEnvelope | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      ('_flow_metadata' in parsed || 'notes' in parsed)
      ? (parsed as NotesEnvelope)
      : null;
  } catch {
    return null;
  }
}

/** Nota interna que ve la persona, sin la metadata del flujo de estados. */
export function visibleInternalNote(raw: string | null | undefined): string {
  const envelope = parseEnvelope(raw);
  if (!envelope) return asText(humanizeInternalNotes(raw));
  return (
    asText(envelope.notes) || asText(envelope._flow_metadata?.original_notes)
  );
}

/** ¿La orden ya tiene esta nota, sola o entre otras agregadas antes? */
export function hasInternalNote(
  raw: string | null | undefined,
  note: string,
): boolean {
  return `\n${visibleInternalNote(raw)}\n`.includes(`\n${note.trim()}\n`);
}

/**
 * Agrega una nota debajo de las que hay. En el sobre del flujo la deja en
 * `notes` y en `original_notes`: el siguiente cambio de estado rehace `notes` a
 * partir de `original_notes`, y sin las dos la nota se perdería.
 */
export function appendInternalNote(
  raw: string | null | undefined,
  note: string,
): string {
  const text = [visibleInternalNote(raw), note.trim()]
    .filter(Boolean)
    .join('\n');
  const envelope = parseEnvelope(raw);
  if (!envelope) return text;
  return JSON.stringify({
    ...envelope,
    _flow_metadata: { ...envelope._flow_metadata, original_notes: text },
    notes: text,
  });
}
