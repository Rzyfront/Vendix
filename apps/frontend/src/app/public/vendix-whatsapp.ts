/**
 * WhatsApp de ventas y soporte de Vendix: única fuente del número y del mensaje de demo.
 * Rafael (23-dic-2026): pedir una demo abre WhatsApp con el mensaje listo, sin formulario.
 * `wa.me` abre la app en el celular y WhatsApp Web en el computador.
 */
export const VENDIX_WHATSAPP_NUMBER = '573234668500';
export const VENDIX_WHATSAPP_DISPLAY = '+57 323 466 8500';

export function vendixWhatsappUrl(message: string): string {
  return `https://wa.me/${VENDIX_WHATSAPP_NUMBER}?text=${encodeURIComponent(message)}`;
}

/** `context` completa la frase según la página, por ejemplo «para mi restaurante». */
export function vendixDemoMessage(context?: string): string {
  return `Hola, quiero una demo de Vendix${context ? ` ${context}` : ''}.`;
}

export function vendixDemoUrl(context?: string): string {
  return vendixWhatsappUrl(vendixDemoMessage(context));
}
