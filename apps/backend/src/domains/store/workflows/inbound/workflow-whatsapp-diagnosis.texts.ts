/** QUI-1547 · How a «Responder con IA» turn ended, in Spanish. Pure. */

const OUTCOME_ES: Record<string, string> = {
  replied: 'Respondió',
  handoff: 'Pasó el chat a una persona',
  ended: 'Terminó el turno',
  no_reply: 'No respondió',
  limit: 'No respondió por un límite',
  window_closed: 'No respondió: la ventana de 24 horas estaba cerrada',
  error: 'Falló',
};

const REASON_ES: Record<string, string> = {
  paused: 'la IA está pausada en este chat',
  handed_off: 'el chat se pasó a una persona',
  silenced: 'la IA estaba en silencio temporal en este chat',
  assigned: 'el chat está asignado a una persona',
  human_replied: 'una persona de la tienda escribió en el chat',
  replies_cap: 'se llegó al tope de respuestas de la IA en este chat',
  no_tokens: 'no quedan créditos de IA',
  plan_not_included: 'el plan de la tienda no incluye la IA en flujos',
  window_closed: 'la ventana de 24 horas de WhatsApp estaba cerrada',
  already_answered: 'el mensaje ya estaba respondido',
  provider_error: 'el proveedor de IA falló',
  no_conversation: 'no se encontró el chat de WhatsApp',
  empty_answer: 'la IA no produjo un texto',
  discarded_answered: 'se descartó la respuesta porque alguien contestó antes',
  sent: 'se envió la respuesta',
  template_sent: 'se envió una plantilla aprobada',
  closing_failed: 'no se pudo crear lo que pidió el cliente',
  person_promised: 'la IA le dijo al cliente que una persona le confirma',
  tool_handoff: 'la IA decidió pasarlo a una persona',
  tool_end_turn: 'la IA decidió terminar su turno',
};

export function agentReasonEs(reason: string): string {
  if (REASON_ES[reason]) return REASON_ES[reason];
  if (reason.startsWith('discarded_')) {
    const why = reason.slice('discarded_'.length);
    return `se descartó la respuesta: ${REASON_ES[why] ?? why}`;
  }
  return reason;
}

export function agentResultEs(payload: unknown): {
  outcome: string;
  reason: string;
  text: string;
} | null {
  const p = payload as { outcome?: unknown; reason?: unknown } | null;
  if (!p || typeof p.outcome !== 'string') return null;
  const reason = typeof p.reason === 'string' ? p.reason : '';
  const head = OUTCOME_ES[p.outcome] ?? p.outcome;
  return {
    outcome: p.outcome,
    reason,
    text: reason ? `${head}: ${agentReasonEs(reason)}.` : `${head}.`,
  };
}
