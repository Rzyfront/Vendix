import { printFailureMessage } from '../../../../../shared/services/vendix-print/direct-print.service';
import { providerDisplayName } from '../../../../../shared/utils/provider-display-name';
import { Injectable, inject } from '@angular/core';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DocumentPrintService, ROLL_SHEET_STYLES } from '../../../../../shared/services/print';
import { Booking } from '../interfaces/reservation.interface';
import { firstValueFrom } from 'rxjs';
import {
  PlanBookingItinerary,
  ServicePlansService,
} from '../../products/services/service-plans.service';
import { isPlanBooking, planReceiptHtml } from '../utils/plan-receipt.util';

/**
 * Document CSS handed to `DocumentPrintService`. The `@page` rule is NOT here:
 * paper, margin and copies belong to `receipts.printing.reservation` and are
 * resolved by the engine.
 */
const RESERVATION_PRINT_STYLES = `
    @media print {
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      color: #111827;
      margin: 0;
      padding: 0;
      background: #fff;
    }
    .container {
      width: 100%;
      max-width: 100%;
      margin: 0;
      padding: 0;
      box-sizing: border-box;
    }
    .container, .container * { box-sizing: border-box; min-width: 0; }
    .container img { max-width: 100%; height: auto; }
    .container table { border-collapse: collapse; table-layout: fixed; width: 100%; }
    .container td, .container th, .container p, .container h1, .container h2, .container h3, .container span {
      overflow-wrap: anywhere;
      word-break: normal;
    }
    .container .vx-flex-row { display: flex; flex-wrap: wrap; gap: 4px 12px; }
    .container .vx-flex-row > * { flex: 1 1 auto; min-width: 0; }
    .container .vx-cards { display: flex; flex-wrap: wrap; gap: 16px; }
    .container .vx-cards > * { flex: 1 1 140px; min-width: 0; }
    .container .vx-totals { width: 100%; max-width: 260px; margin-left: auto; }
    @media (max-width: 80mm), print and (max-width: 90mm) {
      .container { font-size: 11px; }
      .container h1 { font-size: 15px !important; }
      .container h2 { font-size: 13px !important; }
      .container [style*="padding: 16px"], .container [style*="padding: 14px"] { padding: 6px !important; }
      .container [style*="margin-bottom: 24px"] { margin-bottom: 10px !important; }
      .container th, .container td { padding: 3px 2px !important; font-size: 10px !important; }
      .container [style*="Courier"] { font-size: 10px !important; }
      .container .vx-flex-row { gap: 2px 6px; }
      .container .vx-flex-row > * { flex-basis: 100%; text-align: left !important; }
      .container .vx-cards { gap: 6px; }
      .container .vx-cards > * { flex-basis: 100%; }
      .container .vx-totals { max-width: 100%; }
    }
`;

@Injectable({
  providedIn: 'root',
})
export class ReservationPrintService {
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly toast = inject(ToastService);
  private readonly servicePlans = inject(ServicePlansService);

  async printReservation(booking: Booking): Promise<void> {
    const plan = await this.loadPlan(booking);
    try {
      await this.documentPrint.print({
        document: 'reservation',
        body: this.generateReservationBody(booking, plan),
        title: `Comprobante de Reserva ${booking.booking_number}`,
        styles: RESERVATION_PRINT_STYLES,
        direct: {
          document: 'reservation',
          documentId: booking.id,
          rollStyles: ROLL_SHEET_STYLES,
        },
      });
    } catch (error) {
      console.error('Error al imprimir:', error);
      this.toast.error(printFailureMessage(error, 'No se pudo imprimir la reserva'));
    }
  }

  /**
   * QUI-1060 F2: solo para reservas de plan se pide el itinerario. Una reserva
   * normal no hace ninguna llamada y su comprobante queda idéntico. Si falla la
   * lectura, se imprime el comprobante sin el bloque del plan.
   */
  private async loadPlan(booking: Booking): Promise<PlanBookingItinerary | null> {
    if (!isPlanBooking(booking)) return null;
    try {
      return await firstValueFrom(this.servicePlans.getBookingItinerary(booking.id));
    } catch {
      return null;
    }
  }

  private generateReservationBody(booking: Booking, plan: PlanBookingItinerary | null = null): string {
    let storeName = 'Vendix';
    let storeAddress = '';
    let storePhone = '';
    let storeTaxId = '';
    let storeLogo = '';

    try {
      const authState = localStorage.getItem('vendix_auth_state');
      if (authState) {
        const parsed = JSON.parse(authState);
        const user = parsed.user;
        if (user?.store) {
          storeName = user.store.name || storeName;
          storePhone = user.store.phone || '';
        }
        if (user?.organizations) {
          storeTaxId = user.organizations.taxId || '';
        }
        if (user?.addresses?.length > 0) {
          const addr = user.addresses[0];
          storeAddress = `${addr.address_line1}${addr.address_line2 ? ', ' + addr.address_line2 : ''}, ${addr.city}`;
        }
      }
      const appConfig = localStorage.getItem('vendix_app_config');
      if (appConfig) {
        const parsed = JSON.parse(appConfig);
        if (parsed.branding?.logo?.url) {
          storeLogo = parsed.branding.logo.url;
        }
      }
    } catch (e) {
      console.error('Error reading store config:', e);
    }

    const statusLabels: Record<string, string> = {
      pending: 'Pendiente',
      confirmed: 'Confirmada',
      in_progress: 'En Progreso',
      completed: 'Completada',
      cancelled: 'Cancelada',
      no_show: 'No Presentado',
    };

    const channelLabels: Record<string, string> = {
      pos: 'POS',
      ecommerce: 'Tienda Online',
      whatsapp: 'WhatsApp',
    };

    const fmt = (n: number) => this.currencyService.format(n);

    const createdAt = new Date(booking.created_at).toLocaleDateString('es-CO');
    const bookingDate = new Date(booking.date).toLocaleDateString('es-CO', { timeZone: 'UTC' });
    const startTime = booking.start_time.substring(0, 5);
    const endTime = booking.end_time.substring(0, 5);
    const statusLabel = statusLabels[booking.status] || booking.status;
    const channelLabel = channelLabels[booking.channel] || booking.channel;

    const providerName = booking.provider
      ? providerDisplayName(booking.provider) || 'N/A'
      : null;

    return `
  <div class="container">
    <!-- Header -->
    <div class="vx-flex-row" style="justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #111827; padding-bottom: 20px; margin-bottom: 24px;">
      <div>
        ${storeLogo ? `<img src="${storeLogo}" style="max-height: 50px; margin-bottom: 8px;" alt="Logo" />` : ''}
        <h1 style="margin: 0; font-size: 22px; font-weight: 700;">${storeName}</h1>
        ${storeAddress ? `<p style="margin: 4px 0 0; font-size: 12px; color: #6b7280;">${storeAddress}</p>` : ''}
        ${storeTaxId ? `<p style="margin: 2px 0 0; font-size: 12px; color: #6b7280;">NIT: ${storeTaxId}</p>` : ''}
        ${storePhone ? `<p style="margin: 2px 0 0; font-size: 12px; color: #6b7280;">Tel: ${storePhone}</p>` : ''}
      </div>
      <div style="text-align: right;">
        <h2 style="margin: 0; font-size: 18px; font-weight: 700; color: #111827;">COMPROBANTE DE RESERVA</h2>
        <p style="margin: 4px 0 0; font-size: 16px; font-weight: 600; color: #4f46e5;">${booking.booking_number}</p>
        <p style="margin: 4px 0 0; font-size: 12px; color: #6b7280;">Fecha: ${createdAt}</p>
        <p style="margin: 6px 0 0;">
          <span style="display: inline-block; padding: 2px 10px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; border-radius: 4px; background: #f3f4f6; color: #374151;">
            ${statusLabel}
          </span>
        </p>
      </div>
    </div>

    <!-- Info principal de la reserva -->
    <div class="vx-cards" style="margin-bottom: 24px;">
      <div style="background: #f9fafb; border-radius: 8px; padding: 16px; text-align: center;">
        <p style="margin: 0 0 4px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Fecha</p>
        <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">${bookingDate}</p>
      </div>
      <div style="background: #f9fafb; border-radius: 8px; padding: 16px; text-align: center;">
        <p style="margin: 0 0 4px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Hora</p>
        <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">${startTime} - ${endTime}</p>
      </div>
      <div style="background: #f9fafb; border-radius: 8px; padding: 16px; text-align: center;">
        <p style="margin: 0 0 4px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Canal</p>
        <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">${channelLabel}</p>
      </div>
    </div>

    <!-- Cliente -->
    ${booking.customer ? `
    <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 8px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Cliente</h3>
      <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">${booking.customer.first_name} ${booking.customer.last_name}</p>
      ${booking.customer.email ? `<p style="margin: 2px 0 0; font-size: 13px; color: #6b7280;">${booking.customer.email}</p>` : ''}
      ${booking.customer.phone ? `<p style="margin: 2px 0 0; font-size: 13px; color: #6b7280;">${booking.customer.phone}</p>` : ''}
    </div>` : ''}

    <!-- Servicio -->
    ${booking.product ? `
    <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 8px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Servicio</h3>
      <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">${booking.product.name}</p>
      ${booking.product.service_duration_minutes ? `<p style="margin: 4px 0 0; font-size: 13px; color: #6b7280;">Duración: ${booking.product.service_duration_minutes} min</p>` : ''}
      ${booking.product.base_price != null ? `<p style="margin: 4px 0 0; font-size: 13px; color: #6b7280;">Precio base: ${fmt(booking.product.base_price)}</p>` : ''}
    </div>` : `
    <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 8px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Servicio</h3>
      <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">Uso de la estación</p>
    </div>`}

${plan ? planReceiptHtml(plan, booking.end_time) : ''}    <!-- Profesional -->
    ${providerName ? `
    <div style="border-radius: 8px; padding: 16px; margin-bottom: 24px; border: 1px solid #e5e7eb;">
      <h3 style="margin: 0 0 8px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Profesional</h3>
      <p style="margin: 0; font-size: 14px; font-weight: 600; color: #111827;">${providerName}</p>
    </div>` : ''}

    <!-- Orden asociada -->
    ${booking.order ? `
    <div style="padding: 12px 16px; margin-bottom: 24px; border-left: 3px solid #4f46e5;">
      <p style="margin: 0; font-size: 13px; color: #374151;">Orden de venta: <span style="font-weight: 600; color: #4f46e5;">#${booking.order.order_number}</span></p>
    </div>` : ''}

    <!-- Notas -->
    ${booking.notes ? `
    <div style="background: #f9fafb; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
      <h3 style="margin: 0 0 8px; font-size: 11px; font-weight: 700; color: #6b7280; text-transform: uppercase; letter-spacing: 0.5px;">Notas</h3>
      <p style="margin: 0; font-size: 13px; color: #374151; white-space: pre-wrap;">${booking.notes}</p>
    </div>` : ''}

    <!-- Footer -->
    <div style="text-align: center; padding-top: 24px; border-top: 1px solid #e5e7eb; margin-top: 32px;">
      <p style="margin: 0; font-size: 11px; color: #9ca3af;">
        Generado por ${storeName} · Powered by Vendix
      </p>
    </div>
  </div>`;
  }
}
