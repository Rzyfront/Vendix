import { Injectable, Injector, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { Acknowledgements, BankNotice, PaymentCenterDetail, PaymentCenterItem, ValidateResult } from '../interfaces/payment-center.interface';
import { PaymentCenterService } from './payment-center.service';
import { PaymentRequestsService } from '../../payment-requests/services/payment-requests.service';
import { SaleTicketAutoPrintService } from '../../pos/services/sale-ticket-auto-print.service';

const REASON_MIN = 3;
const REASON_MAX = 500;
const UNTRUSTED_ACK_CODE = 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED';
const WARNINGS_ACK_CODE = 'PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED';

/** Risks the backend lists in `pending_acknowledgements`, with the flag that confirms each. */
const RISKS: Record<string, { text: string; flag: keyof Acknowledgements }> = {
  untrusted: { text: 'no viene firmado por el banco o llegó desde un correo no autorizado', flag: 'acknowledge_untrusted' },
  needs_review: { text: 'no se leyó con seguridad («Sin leer / revisar»)', flag: 'acknowledge_untrusted' },
  outside_window: { text: 'no cae en la ventana de tiempo del pago', flag: 'acknowledge_warnings' },
  account_not_configured: { text: 'llegó a una cuenta que no está configurada como destino', flag: 'acknowledge_warnings' },
  account_unproven: { text: 'no dice a qué cuenta llegó el dinero', flag: 'acknowledge_warnings' },
};

export interface AcknowledgementPrompt {
  title: string;
  message: string;
  acks: Acknowledgements;
}

/**
 * Confirmation for a 409 that only asks to check the transfer in the bank.
 * The backend lists every pending risk at once, so one confirmation sends all
 * the flags they need. `null` for any other error.
 */
export function acknowledgementPrompt(code: string | null | undefined, details: unknown): AcknowledgementPrompt | null {
  if (code !== UNTRUSTED_ACK_CODE && code !== WARNINGS_ACK_CODE) return null;
  const listed = (details as { pending_acknowledgements?: unknown } | null | undefined)?.pending_acknowledgements;
  const known = Array.isArray(listed) ? listed.filter((r): r is string => typeof r === 'string' && r in RISKS) : [];
  const pending = known.length ? known : [code === UNTRUSTED_ACK_CODE ? 'untrusted' : 'outside_window'];
  const acks: Acknowledgements = {};
  for (const risk of pending) acks[RISKS[risk].flag] = true;
  const texts = pending.map((r) => RISKS[r].text);
  const title =
    acks.acknowledge_untrusted && acks.acknowledge_warnings
      ? 'Confirma el aviso antes de verificar'
      : acks.acknowledge_untrusted
        ? 'Aviso no confiable'
        : 'Aviso fuera de lo esperado';
  return {
    title,
    message: `Este aviso ${texts.join('; además, ')}. Úsalo solo si ya verificaste la transferencia en la app de tu banco.`,
    acks,
  };
}

/** El pago que se intentó verificar. */
type LostValidation = Pick<PaymentCenterItem, 'ref'> & Partial<Pick<PaymentCenterItem, 'collected' | 'origin' | 'at_table'>>;

/** Lo cobrado ya está en la caja, la factura y la contabilidad. */
const COLLECTED_TEXT = 'La venta, la caja y la factura no cambian.';

/** Efecto posterior al cobro que falló: el pago SÍ quedó verificado (D16 del PR1). */
const WARNING_TEXT = 'El pago quedó verificado, pero un efecto posterior no se completó. Revisa la orden.';

/**
 * Acciones del módulo Pagos con su diálogo, su motivo obligatorio y su toast.
 * Devuelven `true` cuando la acción se completó (la pantalla recarga).
 * Un aviso no confiable exige confirmar que el pago se verificó en el banco.
 */
@Injectable({ providedIn: 'root' })
export class PaymentActionsService {
  private readonly api = inject(PaymentCenterService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly saleTicket = inject(SaleTicketAutoPrintService);
  private readonly injector = inject(Injector);

  /**
   * @param noticeLabel band and score of the suggested notice (e.g. «Verificado · 85»),
   *   shown in the confirmation so nobody consumes a notice blindly.
   */
  async validate(
    item: Pick<PaymentCenterItem, 'ref' | 'amount' | 'collected'> & Partial<Pick<PaymentCenterItem, 'origin' | 'at_table'>>,
    noticeId?: number,
    noticeLabel?: string,
  ): Promise<boolean> {
    const noticeText = noticeLabel ? `el aviso del banco sugerido (${noticeLabel})` : 'el aviso del banco seleccionado';
    const ok = await this.dialog.confirm({
      title: 'Verificar pago',
      message: noticeId
        ? `Vas a verificar el pago de ${this.money(item.amount)} con ${noticeText}. El aviso queda usado por este pago. ${item.collected ? COLLECTED_TEXT : 'La orden avanza igual que al confirmar el pago desde ella.'}`
        : `Vas a verificar el pago de ${this.money(item.amount)} sin aviso del banco. Hazlo solo si ya viste la transferencia en tu banco.${item.collected ? ` ${COLLECTED_TEXT}` : ''}`,
      confirmText: 'Verificar pago',
    });
    if (!ok) return false;
    const done = await this.runValidate(item, () => this.api.validate(item.ref, noticeId ? { notice_id: noticeId } : {}),
      (acks) => this.api.validate(item.ref, { notice_id: noticeId, ...acks }));
    if (done) this.ticketAfterValidate(item, done.result);
    return !!done;
  }

  async linkNotice(
    notice: BankNotice,
    payment: Pick<PaymentCenterItem, 'ref' | 'amount'> & Partial<Pick<PaymentCenterItem, 'collected' | 'origin' | 'at_table'>>,
  ): Promise<boolean> {
    const ok = await this.dialog.confirm({
      title: 'Enlazar aviso y verificar',
      message: `El aviso de ${this.money(notice.amount ?? 0)} quedará usado por este pago de ${this.money(payment.amount)} y el pago queda verificado. Un aviso solo se puede usar una vez.`,
      confirmText: 'Enlazar y verificar',
    });
    if (!ok) return false;
    const done = await this.runValidate(payment, () => this.api.linkNotice(notice.id, payment.ref),
      (acks) => this.api.linkNotice(notice.id, payment.ref, acks));
    if (done) this.ticketAfterValidate(payment, done.result);
    return !!done;
  }

  /**
   * Verificar la transferencia de una orden la puede dejar pagada: sale su ticket. Manda
   * lo que respondió el servidor: solo trae la orden si esta verificación la cobró. La
   * fila puede estar vieja y otro equipo haberla cobrado ya, con su ticket.
   */
  ticketAfterValidate(
    item: Partial<Pick<PaymentCenterItem, 'ref'>>,
    result?: ValidateResult | null,
  ): void {
    if (!result?.order_id) return;
    const paymentId =
      Number(/^order_payment:(\d+)$/.exec(item.ref ?? '')?.[1]) || result.payment_id;
    void this.saleTicket.afterCharge(result.order_id, {
      paymentId,
      ...(result.await_payment && { awaitPayment: true }),
      ...(result.invoice === false && { invoice: false }),
    });
  }

  /**
   * Falló la verificación, pero el pago pudo quedar cobrado: si la orden quedó pagada
   * sale su ticket. Lo que ya estaba cobrado sacó el suyo al venderse.
   */
  recoverLostValidation(item: LostValidation, error: unknown, since?: number): void {
    if (item.collected) return;
    const [, source, id] = /^(order_payment|payment_request):(\d+)$/.exec(item.ref) ?? [];
    if (source === 'order_payment') {
      void this.saleTicket.recoverCharge(error, item.origin?.order_id, {
        paymentId: Number(id),
        ...(item.at_table && { invoice: false }),
        ...(since !== undefined && { since }),
      });
    } else if (source) {
      this.injector.get(PaymentRequestsService).recoverTicket(Number(id), error, since);
    }
  }

  async reject(item: Pick<PaymentCenterItem, 'ref' | 'amount' | 'source_type' | 'collected'>): Promise<boolean> {
    if (item.collected) return this.markNotArrived(item);
    const reason = await this.askReason({
      title: 'Rechazar pago',
      message:
        item.source_type === 'order_payment'
          ? `El pago de ${this.money(item.amount)} queda rechazado y la orden sigue pendiente de pago. El cliente puede subir otro comprobante.`
          : `El anticipo de ${this.money(item.amount)} queda rechazado y el cliente puede enviar otro comprobante.`,
      label: 'Motivo del rechazo',
      placeholder: 'Ej. El valor del comprobante no coincide',
      confirmText: 'Rechazar pago',
    });
    if (reason === null) return false;
    try {
      await firstValueFrom(this.api.reject(item.ref, reason));
      this.toast.success('Pago rechazado');
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible rechazar el pago.');
      return false;
    }
  }

  /** QUI-1488 · The money is not in the bank. The sale stays as it is: voiding or returning is up to the person. */
  private async markNotArrived(item: Pick<PaymentCenterItem, 'ref' | 'amount'>): Promise<boolean> {
    const reason = await this.askReason({
      title: 'Marcar que no llegó',
      message: `La transferencia de ${this.money(item.amount)} queda como «No llegó». La venta no cambia: después puedes anular el pago o hacer la devolución desde ella.`,
      label: 'Qué pasó',
      placeholder: 'Ej. Revisé la cuenta y no aparece',
      confirmText: 'Marcar «No llegó»',
    });
    if (reason === null) return false;
    try {
      await firstValueFrom(this.api.reject(item.ref, reason));
      this.toast.success('Quedó marcado como «No llegó»');
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible marcar el pago.');
      return false;
    }
  }

  async revert(
    item: Pick<PaymentCenterDetail, 'ref' | 'amount' | 'revert_removes_tip' | 'revert_voids_payment'>,
  ): Promise<boolean> {
    const tip = item.revert_removes_tip ? ' También se quita la propina.' : '';
    const reason = await this.askReason({
      title: 'Revertir verificación',
      message: item.revert_voids_payment === false
        ? `El pago de ${this.money(item.amount)} vuelve a quedar por verificar y el aviso del banco queda libre. La venta no cambia.`
        : `Se anula el pago de ${this.money(item.amount)}: la orden vuelve a quedar sin pago, se revierte su registro contable y el aviso del banco queda libre para enlazarlo al pago correcto.${tip} No se puede deshacer.`,
      label: 'Motivo de la reversión',
      placeholder: 'Ej. El aviso del banco correspondía a otro pedido',
      confirmText: 'Revertir verificación',
    });
    if (reason === null) return false;
    try {
      const result = await firstValueFrom(this.api.revert(item.ref, reason));
      if (result?.warning) {
        this.toast.warning('El pago quedó anulado, pero el aviso del banco sigue retenido. Vuelve a pulsar «Revertir verificación» para terminar de liberarlo.');
      } else {
        this.toast.success('Verificación revertida');
      }
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible revertir la verificación.');
      return false;
    }
  }

  async discardNotice(notice: BankNotice): Promise<boolean> {
    const reason = await this.askReason({
      title: 'Descartar aviso',
      message: 'El aviso deja de aparecer como candidato y no podrá verificar ningún pago.',
      label: 'Motivo',
      placeholder: 'Ej. Es un aviso de otra cuenta',
      confirmText: 'Descartar aviso',
    });
    if (reason === null) return false;
    try {
      await firstValueFrom(this.api.discardNotice(notice.id, reason));
      this.toast.success('Aviso descartado');
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No fue posible descartar el aviso.');
      return false;
    }
  }

  // ---------------------------------------------------------------- helpers

  private async runValidate(
    item: LostValidation,
    first: () => ReturnType<PaymentCenterService['validate']>,
    acknowledged: (acks: Acknowledgements) => ReturnType<PaymentCenterService['validate']>,
  ): Promise<false | { result: ValidateResult | null }> {
    let acks: Acknowledgements | null = null;
    // The backend lists every pending risk at once; a second round only covers
    // a risk that appeared in between (e.g. the notice changed meanwhile).
    for (let round = 0; round < 3; round++) {
      const since = Date.now();
      try {
        const result = await firstValueFrom(acks ? acknowledged(acks) : first());
        this.notifyValidated(result);
        return { result };
      } catch (error) {
        const parsed = parseApiError(error);
        const prompt = round < 2 ? acknowledgementPrompt(parsed.errorCode, parsed.details) : null;
        if (!prompt) {
          this.recoverLostValidation(item, error, since);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible verificar el pago.');
          return false;
        }
        const confirmed = await this.dialog.confirm({
          title: prompt.title,
          message: prompt.message,
          confirmText: 'Ya lo revisé, verificar',
          confirmVariant: 'danger',
        });
        if (!confirmed) return false;
        acks = { ...(acks ?? {}), ...prompt.acks };
      }
    }
    return false;
  }

  private notifyValidated(result: ValidateResult | null | undefined): void {
    if (result?.warning) this.toast.warning(WARNING_TEXT);
    else this.toast.success('Pago verificado');
  }

  /** Pide un motivo de 3 a 500 caracteres; `null` si la persona cancela. */
  private async askReason(data: {
    title: string;
    message: string;
    label: string;
    placeholder: string;
    confirmText: string;
  }): Promise<string | null> {
    let defaultValue = '';
    for (;;) {
      const value = await this.dialog.prompt(
        {
          ...data,
          defaultValue,
          maxLength: REASON_MAX,
          confirmVariant: 'danger',
          helperFor: (typed) => {
            const length = typed.trim().length;
            return length < REASON_MIN ? 'Escribe el motivo (obligatorio, mínimo 3 caracteres).' : `${length}/${REASON_MAX}`;
          },
        },
        { size: 'md' },
      );
      if (value === undefined) return null;
      const clean = value.trim();
      if (clean.length >= REASON_MIN) return clean;
      this.toast.warning('El motivo es obligatorio (mínimo 3 caracteres).');
      defaultValue = value;
    }
  }

  private money(value: number): string {
    return this.currency.format(Number(value) || 0);
  }
}
