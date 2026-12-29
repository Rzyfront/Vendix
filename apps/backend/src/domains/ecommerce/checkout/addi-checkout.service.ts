import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { AddiPaymentsService } from '../../store/payments/services/addi-payments.service';
import { SettingsService } from '../../store/settings/settings.service';
import { CheckoutService } from './checkout.service';
import type { AddiOrderDto, StartAddiOrderDto } from './dto/addi-checkout.dto';

/** Buyer's side of an Addi payment: who may touch the order, then `AddiPaymentsService`. */
@Injectable()
export class AddiCheckoutService {
  constructor(
    private readonly checkout: CheckoutService,
    private readonly addi: AddiPaymentsService,
    private readonly prisma: StorePrismaService,
    private readonly settings: SettingsService,
  ) {}

  async availability(amount: number) {
    return this.addi.availability(this.storeId(), amount, await this.settings.getStoreCurrency());
  }

  async start(dto: StartAddiOrderDto) {
    const storeId = this.storeId();
    const orderId = await this.buyerOrderId(dto);
    return this.addi.startOrder({
      storeId,
      orderId,
      customer: { ...dto.customer },
      redirectUrl: await this.checkout.validateRedirectUrl(dto.redirect_url, storeId),
    });
  }

  async status(dto: AddiOrderDto) {
    return this.addi.orderStatus(await this.buyerOrderId(dto));
  }

  async abandon(dto: AddiOrderDto) {
    const orderId = await this.buyerOrderId(dto);
    await this.addi.abandonOrder(orderId);
    return this.addi.orderStatus(orderId);
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  /** The order of whoever asks: another customer's is never found. */
  private async buyerOrderId(dto: AddiOrderDto): Promise<number> {
    const { public_order_token } = dto;
    const order_id =
      dto.order_id ??
      (public_order_token
        ? (
            await this.prisma.invoice_data_requests.findFirst({
              where: { token: public_order_token, store_id: this.storeId() },
              select: { order_id: true },
            })
          )?.order_id
        : undefined);
    if (!order_id) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id, store_id: this.storeId() },
      select: { customer_id: true },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    await this.checkout.assertOrderAccess(order_id, order.customer_id, public_order_token);
    return order_id;
  }
}
