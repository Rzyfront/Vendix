/** QUI-1478: a stored failure code in plain Spanish. No provider text, no keys. */
const LABELS: Readonly<Record<string, string>> = {
  credentials_rejected: 'El proveedor rechazó la clave',
  credits_exhausted: 'El proveedor no tiene saldo',
  rate_limited: 'El proveedor pidió esperar: demasiadas consultas seguidas',
  provider_timeout: 'El proveedor tardó demasiado',
  provider_unreachable: 'No hubo conexión con el proveedor',
  provider_unavailable: 'El proveedor estaba fuera de servicio',
  request_rejected: 'El proveedor no aceptó la consulta',
  provider_error: 'El proveedor falló sin decir por qué',
  AGENT_CANCELLED: 'La persona canceló la respuesta',
  AGENT_DEADLINE_EXCEEDED: 'La respuesta pasó del tiempo permitido',
  AI_APP_001: 'La función de IA no está configurada',
  AI_APP_003: 'La función de IA está apagada',
  AI_APP_004: 'La función llegó a su límite de consultas por minuto',
  AI_CONFIG_001: 'La conexión asignada no existe o está apagada',
  AI_PROVIDER_002: 'No hay un proveedor de IA configurado',
  AI_REQUEST_001: 'El modelo configurado no sirve para esta función',
};

export function describeFailure(stored: string | null | undefined): string {
  if (!stored || stored === '[redacted]') return 'Sin detalle guardado';
  const [code, status] = stored.split(':');
  const label = LABELS[code] ?? `Otra causa (${code.slice(0, 64)})`;
  return status ? `${label} (código ${status.slice(0, 3)})` : label;
}
