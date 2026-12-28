import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PaymentRequestReceiptSubmittedEvent } from './interfaces/payment-request-events.interface';
import { randomUUID } from 'crypto';
import { RequestContextService } from '@common/context/request-context.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { S3Service } from '@common/services/s3.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { PaymentLinksService } from '../../store/payment-links/payment-links.service';
import { AddiPaymentsService } from '../../store/payments/services/addi-payments.service';
import { ADDI_LINK_APPROVED_MESSAGE } from '../../store/payments/utils/addi-attempt.util';
import { hashPaymentRequestToken } from '../../store/payment-requests/payment-requests.service';
import { listOnlinePageMethods } from '../checkout/utils/online-payment-methods.util';
import { StartAddiDto, StartWompiDto, SubmitTransferDto } from './dto/payment-requests-public.dto';
import { SniffedBinaryMime, sniffBinaryMime } from '@common/utils/file-signature.util';
import { resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { BOOKING_ORDER_PAID_SELECT, bookingOrderPaid } from '../../store/reservations/booking-order-paid.util';
import { withStationTerms } from '../../store/service-stations/booking-offer/booking-offer.util';
import { bookingIdFromRentalPurpose } from '../../store/reservations/rental-prepay/rental-prepay.service';
import {
  STATION_DEPOSIT_TERMS_SELECT,
  stationDepositTerms,
  type StationDepositTerms,
} from '../../store/service-stations/station-booking-charge.util';

export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
const RECEIPT_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

export type { PublicMethodKind } from '../checkout/utils/online-payment-methods.util';

/** QUI-1283: what the page needs to explain the deposit of a station booking. */
export type PublicStationDeposit =
  | ({ mode: 'consumable'; optional: boolean } & StationDepositTerms)
  | { mode: 'rental'; total_amount: number; balance_after: number };

/**
 * Public side of the payment page. The token (sha256-hashed) is the only
 * credential; the store comes from the storefront domain via the request
 * context, so a token of another store is simply "not found".
 */
@Injectable()
export class PaymentRequestsPublicService {
  private readonly logger = new Logger(PaymentRequestsPublicService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly paymentLinks: PaymentLinksService,
    private readonly s3: S3Service,
    private readonly s3PathHelper: S3PathHelper,
    private readonly events: EventEmitter2,
    private readonly addi: AddiPaymentsService,
  ) {}

  async get(token: string) {
    const row = await this.load(token);
    const effective = this.effectiveStatus(row);
    const attempt = ['pending', 'expired'].includes(effective)
      ? await this.addi.paymentRequestAttempt(row.store_id, row.id)
      : null;
    // Approved by Addi and about to be settled, or for another amount and under review: in
    // process, also past its expiry. Nobody is told to ask for another link to pay.
    const status = attempt?.approved || attempt?.review ? 'pending' : effective;
    const addi = status === 'pending' ? attempt : null;
    // The page asks often while it waits for Addi: its limits do not matter then.
    const methods = status === 'pending' ? await this.listMethods(row, !addi?.waiting) : [];
    // The page prints the hold expiry and the payment date in the store's clock, not the visitor's.
    const timezone = await resolveStoreTimezone(this.prisma, row.store_id);
    return {
      amount: Number(row.amount),
      timezone,
      currency: row.currency,
      description: row.description,
      status,
      expires_at: row.expires_at,
      paid_at: row.paid_at,
      rejection_reason: status === 'pending' ? row.rejection_reason : null,
      has_receipt: !!row.transfer_receipt_s3_key,
      methods,
      addi,
      addi_late: status === 'pending' ? null : await this.addi.paymentRequestLateMessage(row.store_id, row.id),
      station_deposit: await this.stationDeposit(row, status),
    };
  }

  async startWompi(token: string, dto: StartWompiDto) {
    const row = await this.load(token);
    this.assertPayable(row);
    await this.assertNotWaitingAddi(row);

    if (row.payment_link_id) {
      const existing = await this.prisma.payment_links.findFirst({
        where: { id: row.payment_link_id },
      });
      if (
        existing &&
        existing.status === 'active' &&
        (!existing.expires_at || existing.expires_at > new Date())
      ) {
        return { checkout_url: existing.checkout_url };
      }
    }

    const returnUrl = await this.storeReturnUrl(dto.return_url);
    let link: { id: number; checkout_url: string } | undefined;
    try {
      const created = await this.paymentLinks.create({
        name: row.description.slice(0, 255),
        description: row.description,
        single_use: true,
        collect_shipping: false,
        amount_in_cents: Math.round(Number(row.amount) * 100),
        currency: row.currency,
        ...(row.expires_at && row.expires_at > new Date()
          ? { expires_at: row.expires_at.toISOString() }
          : {}),
        ...(returnUrl ? { redirect_url: returnUrl } : {}),
      });
      link = created.data as { id: number; checkout_url: string };
    } catch (err: unknown) {
      this.logger.warn(
        `Payment request ${row.id}: Wompi link failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    if (!link?.id) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_WOMPI_UNAVAILABLE);
    }

    const claimed = await this.prisma.payment_requests.updateMany({
      where: { id: row.id, payment_link_id: row.payment_link_id ?? null },
      data: { payment_link_id: link.id, updated_at: new Date() },
    });
    if (claimed.count === 1) return { checkout_url: link.checkout_url };

    // A concurrent call attached its own link first: use that one.
    await this.paymentLinks.deactivate(link.id).catch(() => undefined);
    const fresh = await this.load(token);
    // Addi approved it meanwhile: its link is not a page to pay.
    await this.assertNotWaitingAddi(fresh);
    const winner = fresh.payment_link_id
      ? await this.prisma.payment_links.findFirst({ where: { id: fresh.payment_link_id } })
      : null;
    if (!winner) throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_WOMPI_UNAVAILABLE);
    return { checkout_url: winner.checkout_url };
  }

  /** QUI-1406: opens (or returns) the Addi page of this payment. */
  async startAddi(token: string, dto: StartAddiDto) {
    const row = await this.load(token);
    this.assertPayable(row);
    const redirectUrl = await this.storeReturnUrl(dto.return_url);
    if (!redirectUrl) throw new VendixHttpException(ErrorCodes.PAY_ADDI_UNAVAILABLE_001);
    const page = await this.addi.startPaymentRequest({
      storeId: row.store_id,
      request: row,
      customer: { ...dto.customer },
      redirectUrl,
      replacesLinkId: row.payment_link_id,
    });
    // Nobody is sent to that Wompi page again: after Addi, paying with Wompi opens another.
    if (row.payment_link_id) {
      await this.paymentLinks.deactivate(row.payment_link_id).catch(() => undefined);
    }
    return page;
  }

  /** «Pagar de otra forma»: the Addi request stops blocking the other methods. */
  async abandonAddi(token: string) {
    const row = await this.load(token);
    this.assertPayable(row);
    await this.addi.abandonPaymentRequest(row.store_id, row.id);
    return this.get(token);
  }

  async submitTransfer(
    token: string,
    file: Express.Multer.File | undefined,
    dto: SubmitTransferDto,
  ) {
    const row = await this.load(token);
    this.assertPayable(row);
    await this.assertNotWaitingAddi(row);

    if (!file) throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_RECEIPT_REQUIRED);
    if (!file.mimetype || !RECEIPT_MIME_TYPES.includes(file.mimetype)) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_RECEIPT_TYPE);
    }
    const size = file.size ?? file.buffer?.length ?? 0;
    if (size > RECEIPT_MAX_BYTES) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_RECEIPT_SIZE);
    }
    // The declared type comes from the file name: the bytes must prove an image or PDF.
    const contentType = sniffBinaryMime(file.buffer);
    if (!contentType) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_RECEIPT_TYPE);
    }

    let method_id: number | null = null;
    if (dto.method_id) {
      const method = await this.prisma.store_payment_methods.findFirst({
        where: {
          id: dto.method_id,
          state: 'enabled',
          system_payment_method: { type: 'bank_transfer' },
        },
        select: { id: true },
      });
      if (!method) throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_METHOD_INVALID);
      method_id = method.id;
    }

    const key = await this.uploadReceipt(file, contentType);
    const now = new Date();
    const claimed = await this.prisma.payment_requests.updateMany({
      where: { id: row.id, status: 'pending' },
      data: {
        status: 'awaiting_confirmation',
        transfer_receipt_s3_key: key,
        transfer_reference: dto.reference?.trim() || null,
        transfer_store_payment_method_id: method_id,
        transfer_submitted_at: now,
        rejection_reason: null,
        updated_at: now,
      },
    });
    if (claimed.count !== 1) {
      throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_AWAITING_CONFIRMATION);
    }
    // The admin confirms the transfer by hand; without this nobody learns a receipt arrived.
    const submitted: PaymentRequestReceiptSubmittedEvent = {
      store_id: row.store_id,
      payment_request_id: row.id,
      amount: Number(row.amount),
      purpose: row.purpose,
      description: row.description,
    };
    this.events.emit('payment_request.receipt_submitted', submitted);
    return { status: 'awaiting_confirmation' as const };
  }

  // --- helpers -------------------------------------------------------------

  /**
   * QUI-1283: how the station treats this money, so the customer knows before paying. Null for any other request
   * and once there is nothing left to pay. It only explains: a failed read never blocks the payment page.
   */
  private async stationDeposit(
    row: { id: number; store_id: number; purpose: string; amount: unknown },
    status: string,
  ): Promise<PublicStationDeposit | null> {
    if (status !== 'pending' && status !== 'awaiting_confirmation') return null;
    const rentalBookingId = bookingIdFromRentalPurpose(row.purpose);
    if (rentalBookingId == null && row.purpose !== 'service_deposit') return null;
    try {
      return rentalBookingId != null
        ? await this.rentalDeposit(row, rentalBookingId)
        : await this.consumableDeposit(row);
    } catch (err: unknown) {
      this.logger.warn(`Payment request ${row.id}: deposit terms not read: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  private async consumableDeposit(row: { id: number; store_id: number }): Promise<PublicStationDeposit | null> {
    const deposit = await this.prisma.service_deposits.findFirst({
      where: { store_id: row.store_id, payment_request_id: row.id, kind: 'received' },
      select: { booking_id: true },
    });
    if (!deposit?.booking_id) return null;
    const allocation = await this.prisma.service_allocations.findFirst({
      where: { store_id: row.store_id, booking_id: deposit.booking_id },
      orderBy: { id: 'desc' },
      select: { station_terms: true, station: { select: { deposit_policy: true, ...STATION_DEPOSIT_TERMS_SELECT } } },
    });
    if (!allocation?.station) return null;
    // QUI-1413: the customer reads the conditions the booking was made with, the same ones it is settled with.
    const station = withStationTerms(allocation.station, allocation.station_terms);
    return {
      mode: 'consumable',
      optional: station.deposit_policy !== 'required',
      ...stationDepositTerms(station),
    };
  }

  /** The booking's order (or its frozen quote) tells what is left after this payment. */
  private async rentalDeposit(
    row: { store_id: number; amount: unknown },
    bookingId: number,
  ): Promise<PublicStationDeposit | null> {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: row.store_id },
      select: { quoted_amount: true, order_id: true },
    });
    if (!booking) return null;
    const order = booking.order_id != null
      ? await this.prisma.orders.findFirst({
          where: { id: booking.order_id, store_id: row.store_id },
          select: BOOKING_ORDER_PAID_SELECT,
        })
      : null;
    const total = Number(order?.grand_total ?? booking.quoted_amount ?? 0);
    const paid = order ? bookingOrderPaid(order).paidCents / 100 : 0;
    const balance = Math.max(0, Math.round((total - paid - Number(row.amount)) * 100) / 100);
    return { mode: 'rental', total_amount: total, balance_after: balance };
  }

  /**
   * Wompi sends the customer to `return_url` after paying, and the link is reused by
   * later visitors, so only a host registered to this store is accepted (no open
   * redirect). Anything else is dropped and Wompi shows its own result page.
   */
  private async storeReturnUrl(raw?: string): Promise<string | null> {
    if (!raw) return null;
    let host: string;
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return null;
    }
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return null;
    const domains = await this.prisma.domain_settings.findMany({
      where: { store_id },
      select: { hostname: true },
    });
    const allowed = domains
      .map((d) => (d.hostname ?? '').toLowerCase())
      .filter((h) => h.length > 0);
    if (allowed.some((h) => host === h || host.endsWith(`.${h}`))) return raw;
    this.logger.warn(`Payment request return_url host '${host}' is not a domain of store ${store_id}; dropped`);
    return null;
  }

  private async load(token: string) {
    const row = await this.prisma.payment_requests.findFirst({
      where: { public_token_hash: hashPaymentRequestToken(token ?? '') },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.PAYMENT_REQUEST_NOT_FOUND);
    return row;
  }

  /** `pending` past `expires_at` reads as `expired`; a receipt in review never expires (A9). */
  private effectiveStatus(row: { status: string; expires_at: Date | null }): string {
    if (row.status === 'pending' && row.expires_at && row.expires_at < new Date()) {
      return 'expired';
    }
    return row.status;
  }

  private assertPayable(row: { status: string; expires_at: Date | null }): void {
    const status = this.effectiveStatus(row);
    if (status === 'pending') return;
    const code = {
      paid: ErrorCodes.PAYMENT_REQUEST_ALREADY_PAID,
      cancelled: ErrorCodes.PAYMENT_REQUEST_CANCELLED,
      expired: ErrorCodes.PAYMENT_REQUEST_EXPIRED,
      awaiting_confirmation: ErrorCodes.PAYMENT_REQUEST_AWAITING_CONFIRMATION,
    }[status];
    throw new VendixHttpException(code ?? ErrorCodes.PAYMENT_REQUEST_INVALID_STATE);
  }

  /**
   * Online methods of the store (no cash, wallet or cash-on-delivery), as the page
   * renders them. Addi out of its limits is shown with the reason, not hidden.
   */
  private async listMethods(
    row: { store_id: number; amount: unknown; currency: string },
    askAddi: boolean,
  ) {
    const amount = Number(row.amount);
    const methods = await listOnlinePageMethods(this.prisma, amount);
    return Promise.all(
      methods.map(async (method) => {
        if (method.kind !== 'addi' || !askAddi) return method;
        const { available, message } = await this.addi.availability(
          row.store_id, amount, row.currency,
        );
        return { ...method, unavailable_reason: available ? null : message };
      }),
    );
  }

  /** Two gateways never charge the same payment: first the one that is open. */
  private async assertNotWaitingAddi(row: { id: number; store_id: number }): Promise<void> {
    const attempt = await this.addi.paymentRequestAttempt(row.store_id, row.id);
    if (attempt?.approved) {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_APPROVED_001, ADDI_LINK_APPROVED_MESSAGE);
    }
    if (attempt?.waiting) throw new VendixHttpException(ErrorCodes.PAY_ADDI_WAITING_001);
  }

  /** Same key convention as checkout receipts, under `/payment-requests`. The key is stored, never a URL. */
  private async uploadReceipt(file: Express.Multer.File, contentType: SniffedBinaryMime): Promise<string> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { id: true, slug: true, organization_id: true },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    const organization = await this.prisma.organizations.findUnique({
      where: { id: store.organization_id },
      select: { id: true, slug: true },
    });
    if (!organization) throw new VendixHttpException(ErrorCodes.ORG_FIND_001);

    const base = this.s3PathHelper.buildReceiptPath(
      { id: organization.id, slug: organization.slug },
      { id: store.id, slug: store.slug },
    );
    const now = new Date();
    const year = String(now.getUTCFullYear());
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');
    const leaf = (file.originalname ?? '').split(/[\\/]/).pop() ?? '';
    const safe = leaf.replace(/[^a-zA-Z0-9._-]/g, '_') || 'receipt';
    const key = `${base}/payment-requests/${year}/${month}/${randomUUID()}-${safe}`;
    await this.s3.uploadFile(file.buffer, key, contentType);
    return key;
  }
}
