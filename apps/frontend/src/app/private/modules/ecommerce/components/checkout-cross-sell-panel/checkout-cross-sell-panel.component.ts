import {
  ChangeDetectionStrategy,
  Component,
  inject,
  input,
  model,
  output,
} from '@angular/core';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  CurrencyFormatService,
  CurrencyPipe,
} from '../../../../../shared/pipes/currency';
import { EcommerceProduct } from '../../services/catalog.service';
import { crossSellNeedsSelector } from '../../../../../shared/utils/checkout-cross-sell.util';

/**
 * Paso «¿Se te olvidó algo?» antes de pagar (QUI-1138).
 *
 * Solo pinta: el checkout decide qué productos sugerir y hace la adición.
 * Cerrar con la X deja al cliente en el paso donde estaba; «No, gracias» y
 * «Continuar al pago» emiten `continue`.
 */
@Component({
  selector: 'app-checkout-cross-sell-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalComponent, ButtonComponent, IconComponent, CurrencyPipe],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      size="lg"
      [title]="title()"
      subtitle="Agrégalo con un toque antes de pagar"
      [fullScreenOnMobile]="true"
    >
      <div
        class="grid grid-cols-2 sm:grid-cols-3 gap-3"
        [attr.data-currency]="currencyCode()"
      >
        @for (product of products(); track product.id) {
          @let added = addedIds().includes(product.id);
          <div
            class="flex flex-col rounded-xl border border-gray-200 bg-surface overflow-hidden"
          >
            <div class="aspect-square bg-gray-50 flex items-center justify-center">
              @if (product.image_url) {
                <img
                  [src]="product.image_url"
                  [alt]="product.name"
                  loading="lazy"
                  class="w-full h-full object-cover"
                />
              } @else {
                <app-icon name="image" [size]="28" class="text-gray-300" />
              }
            </div>
            <div class="flex flex-col gap-2 p-2.5 flex-1">
              <p
                class="text-sm font-medium text-gray-900 line-clamp-2"
                [title]="product.name"
              >
                {{ product.name }}
              </p>
              <p class="text-sm font-semibold text-primary-600 mt-auto">
                {{ product.final_price | currency }}
              </p>
              <app-button
                [variant]="added ? 'outline' : 'secondary'"
                size="sm"
                [fullWidth]="true"
                [disabled]="added || addingId() === product.id"
                [loading]="addingId() === product.id"
                (clicked)="add.emit(product)"
              >
                <app-icon
                  slot="icon"
                  [name]="added ? 'check' : needsSelector(product) ? 'eye' : 'plus'"
                  [size]="16"
                />
                {{ added ? 'Agregado' : 'Agregar' }}
              </app-button>
            </div>
          </div>
        }
      </div>

      <div
        slot="footer"
        class="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-3 w-full"
      >
        <p class="text-sm text-gray-600" [attr.data-currency]="currencyCode()">
          Subtotal:
          <span class="font-semibold text-gray-900">{{
            subtotal() | currency
          }}</span>
        </p>
        <app-button
          variant="primary"
          size="md"
          [loading]="continuing()"
          [disabled]="continuing()"
          (clicked)="continue.emit()"
        >
          <app-icon slot="icon" name="arrow-right" [size]="18" />
          {{
            addedIds().length > 0
              ? 'Continuar al pago'
              : 'No, gracias, continuar al pago'
          }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CheckoutCrossSellPanelComponent {
  private readonly currencyService = inject(CurrencyFormatService);
  /** El `CurrencyPipe` de Vendix es impuro: el atributo fuerza su repintado. */
  protected readonly currencyCode = this.currencyService.currencyCode;

  readonly isOpen = model<boolean>(false);
  readonly title = input<string>('');
  readonly products = input<EcommerceProduct[]>([]);
  /** Productos que el cliente ya agregó desde este paso. */
  readonly addedIds = input<number[]>([]);
  readonly addingId = input<number | null>(null);
  readonly subtotal = input<number>(0);
  /** Recotizando el envío antes de pasar al pago. */
  readonly continuing = input<boolean>(false);

  readonly add = output<EcommerceProduct>();
  readonly continue = output<void>();

  protected needsSelector(product: EcommerceProduct): boolean {
    return crossSellNeedsSelector(product);
  }
}
