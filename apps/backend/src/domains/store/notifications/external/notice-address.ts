import { RequestContextService } from '@common/context/request-context.service';
import { maskEmail } from '../my-notifications.service';

/** `c***@correo.com` o `***4567`. */
export function maskNoticeAddress(channel: 'email' | 'whatsapp', address: string): string {
  if (!address) return address;
  return channel === 'email' ? (maskEmail(address) ?? '') : `***${address.slice(-4)}`;
}

/**
 * Solo quien puede cambiar la lista ve los correos y números completos. El
 * cajero lee ajustes y cierres, pero no el contacto personal del dueño.
 */
export function visibleNoticeAddress(channel: 'email' | 'whatsapp', address: string): string {
  const context = RequestContextService.getContext();
  const manages = context?.is_super_admin || context?.permissions?.includes('store:settings:update');
  return manages ? address : maskNoticeAddress(channel, address);
}
