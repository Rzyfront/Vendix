import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Header,
  UseInterceptors,
} from '@nestjs/common';
import { ImageSizesInterceptor } from '@common/public-images/image-sizes.interceptor';
import { CartService } from './cart.service';
import {
  AddToCartDto,
  UpdateCartItemDto,
  SyncCartDto,
  CartSummaryDto,
} from './dto/cart.dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { OptionalAuth } from '@common/decorators/optional-auth.decorator';

@Controller('ecommerce/cart')
@UseInterceptors(ImageSizesInterceptor)
@UseGuards(JwtAuthGuard)
export class CartController {
  constructor(private readonly cart_service: CartService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  async getCart() {
    // store_id y user_id se resuelven automáticamente desde el dominio y el JWT
    const data = await this.cart_service.getCart();
    return { success: true, data };
  }

  @Post('items')
  @Header('Cache-Control', 'no-store')
  async addItem(@Body() dto: AddToCartDto) {
    // store_id y user_id se resuelven automáticamente
    const data = await this.cart_service.addItem(dto);
    return { success: true, data };
  }

  @Put('items/:id')
  @Header('Cache-Control', 'no-store')
  async updateItem(
    @Param('id') item_id: string,
    @Body() dto: UpdateCartItemDto,
  ) {
    // store_id y user_id se resuelven automáticamente
    const data = await this.cart_service.updateItem(parseInt(item_id, 10), dto);
    return { success: true, data };
  }

  @Delete('items/:id')
  @Header('Cache-Control', 'no-store')
  async removeItem(@Param('id') item_id: string) {
    // store_id y user_id se resuelven automáticamente
    const data = await this.cart_service.removeItem(parseInt(item_id, 10));
    return { success: true, data };
  }

  @Delete()
  @Header('Cache-Control', 'no-store')
  async clearCart() {
    // store_id y user_id se resuelven automáticamente
    return this.cart_service.clearCart();
  }

  @Post('sync')
  @Header('Cache-Control', 'no-store')
  async syncCart(@Body() dto: SyncCartDto) {
    // store_id y user_id se resuelven automáticamente
    const data = await this.cart_service.syncFromLocalStorage(dto);
    return { success: true, data };
  }

  /**
   * Guest-friendly cart summary. Quotes automatic promotional discounts for a
   * set of items sent by the storefront (localStorage cart) without touching
   * the persisted cart. @OptionalAuth so guests can call it; store context is
   * resolved from the domain.
   */
  @Post('summary')
  @OptionalAuth()
  @Header('Cache-Control', 'no-store')
  async getSummary(@Body() dto: CartSummaryDto) {
    const data = await this.cart_service.getCartSummary(dto.items);
    return { success: true, data };
  }
}
