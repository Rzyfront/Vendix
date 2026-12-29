/** Redact capability credentials carried in service-session URL paths. */
export function redactSensitiveRoute(value: unknown, requestUrl?: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return String(value ?? '');
  let sanitized = value
    .replace(
      /((?:^|\/)ecommerce\/(?:service-sessions|service-proposals)\/)[^/?#]+/gi,
      '$1[REDACTED]',
    )
    .replace(/([?&](?:token|stream_ticket)=)[^&#]*/gi, '$1[REDACTED]')
    // Documento (u6-04) o nombre (u6-37) de un tercero que se busca en el archivo histórico.
    .replace(/\/store\/imports\/archive\/[^?#]*\?[^#]*/gi, (route) => route.replace(/([?&](?:document|name)=)[^&]*/gi, '$1[REDACTED]'))
    // Llaves de Vendix, vayan donde vayan.
    .replace(/vdx_(?:live|test|mcp|mcpat|mcprt)_[\w-]+/g, '[REDACTED]');
  if (typeof requestUrl === 'string') {
    const match = requestUrl.match(/(?:^|\/)ecommerce\/(?:service-sessions|service-proposals)\/([A-Za-z0-9_-]{43})(?:[/?#]|$)/i);
    if (match?.[1]) sanitized = sanitized.split(match[1]).join('[REDACTED]');
  }
  return sanitized;
}
