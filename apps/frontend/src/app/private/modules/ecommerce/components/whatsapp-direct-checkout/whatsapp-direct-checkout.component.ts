import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Observable } from 'rxjs';

import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CartService } from '../../services/cart.service';
import {
  CheckoutService,
  GuestCheckoutCustomer,
  WhatsappCheckoutResponse,
} from '../../services/checkout.service';
import { StoreUiService } from '../../services/store-ui.service';
import { WhatsappOrderMessageService } from '../../services/whatsapp-order-message.service';
import {
  GuestCheckoutData,
  GuestCheckoutDataModalComponent,
} from '../guest-checkout-data-modal/guest-checkout-data-modal.component';
import {
  hasGuestNameAndPhone,
  readGuestContact,
  rememberGuestContact,
} from '../../utils/guest-contact-memory.util';

/**
 * Botón de WhatsApp del carrito y de su barra: pedido DIRECTO, como antes de
 * CP-tienda-checkout-whatsapp. Registro obligatorio sin sesión → login;
 * invitado → modal corto de datos; luego `POST /ecommerce/checkout/whatsapp`
 * crea la orden, se copia el pedido y se abre el chat de la tienda con ese
 * texto. El invitado termina en `/pedido/<token>`; con sesión, en su pedido.
 *
 * Adiciones y reservas no caben en ese endpoint: con ellas se sigue al
 * checkout por el canal WhatsApp (mismo final: wa.me con el pedido).
 */
@Component({
  selector: 'app-whatsapp-direct-checkout',
  standalone: true,
  imports: [GuestCheckoutDataModalComponent],
  template: `<app-guest-checkout-data-modal (completed)="onGuestData($event)" />`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WhatsappDirectCheckoutComponent {
  private readonly auth = inject(AuthFacade);
  private readonly tenantFacade = inject(TenantFacade);
  private readonly cartService = inject(CartService);
  private readonly checkoutService = inject(CheckoutService);
  private readonly storeUi = inject(StoreUiService);
  private readonly message = inject(WhatsappOrderMessageService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  private readonly guestModal = viewChild(GuestCheckoutDataModalComponent);
  private awaitingGuestData = false;

  /** Orden en curso (evita doble pedido por doble toque). */
  readonly busy = signal(false);

  start(): void {
    if (this.busy()) return;
    const authenticated = this.auth.isAuthenticated();
    const checkout =
      this.tenantFacade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.checkout;
    if (checkout?.require_registration && !authenticated) {
      this.storeUi.openLoginModal();
      return;
    }
    if (!this.fitsDirectOrder()) {
      void this.router.navigate(['/checkout'], {
        queryParams: { channel: 'whatsapp' },
      });
      return;
    }
    if (!authenticated) {
      // Rafael 23:44: si ya dio nombre y teléfono (compra anterior, el modal
      // de esta sesión o «Tus datos» del checkout), no se vuelve a preguntar.
      const known = readGuestContact();
      if (hasGuestNameAndPhone(known)) {
        this.placeOrder(known);
        return;
      }
      this.awaitingGuestData = true;
      this.guestModal()?.open(known);
      return;
    }
    this.placeOrder(null);
  }

  /** Modal del invitado: `null` = cerró sin datos (el nombre es obligatorio). */
  onGuestData(data: GuestCheckoutData | null): void {
    if (!this.awaitingGuestData) return;
    this.awaitingGuestData = false;
    if (!data) return;
    rememberGuestContact(data);
    this.placeOrder(data);
  }

  private fitsDirectOrder(): boolean {
    const items = this.cartService.cart()?.items ?? [];
    return (
      !this.cartService.hasBookableServices() &&
      !items.some((i) => i.options?.option_ids?.length)
    );
  }

  private placeOrder(guest: GuestCheckoutData | null): void {
    const items = (this.cartService.cart()?.items ?? []).map((i) => ({
      product_id: i.product_id,
      product_variant_id: i.product_variant_id ?? undefined,
      quantity: i.quantity,
      // La presentación elegida viaja: sin ella el pedido sale al precio de
      // la presentación por defecto.
      price_tier_id: i.price_tier?.id ?? undefined,
      notes: i.notes?.trim() || undefined,
    }));
    if (items.length === 0) return;

    this.busy.set(true);
    this.checkoutService
      .whatsappCheckout({
        items,
        guest_customer: this.toGuestCustomer(guest),
        ...(guest?.contact_consent !== undefined
          ? { contact_consent: guest.contact_consent }
          : {}),
        ...(guest?.smart_ads_consent !== undefined
          ? { smart_ads_consent: guest.smart_ads_consent }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.busy.set(false);
          if (!response.success) return;
          this.message.send(response.data, this.messageOptions(response.data, guest));
          this.afterOrder(response.data);
        },
        error: (err) => {
          this.busy.set(false);
          this.toast.error(
            extractApiErrorMessage(err),
            'No se pudo procesar tu pedido',
          );
        },
      });
  }

  /** Saludo con el nombre del comprador; teléfono y dirección si los hay. */
  private messageOptions(
    order: WhatsappCheckoutResponse,
    guest: GuestCheckoutData | null,
  ) {
    const customer = order.customer;
    const name = guest
      ? `${guest.first_name ?? ''} ${guest.last_name ?? ''}`
      : `${customer?.first_name ?? ''} ${customer?.last_name ?? ''}`;
    const addr = customer?.address;
    const addressText = addr
      ? [addr.address_line1, addr.address_line2, addr.city, addr.state_province]
          .filter(Boolean)
          .join(', ')
      : '';
    return {
      customerName: name.trim(),
      contactPhone: guest?.phone || customer?.phone || undefined,
      deliveryLines: addressText ? [`*Dirección de envío:* ${addressText}`] : [],
    };
  }

  private afterOrder(order: WhatsappCheckoutResponse): void {
    // El backend ya vació el carrito con sesión; aquí se refleja localmente.
    const cleared = this.cartService.clearAllCart() as Observable<unknown> | void;
    cleared?.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      error: () => undefined,
    });
    if (!this.auth.isAuthenticated() && order.public_order_token) {
      void this.router.navigate(['/pedido', order.public_order_token]);
    } else if (this.auth.isAuthenticated()) {
      void this.router.navigate(['/account/orders', order.order_id]);
    }
  }

  private toGuestCustomer(
    data: GuestCheckoutData | null,
  ): GuestCheckoutCustomer | undefined {
    if (!data) return undefined;
    return {
      first_name: data.first_name,
      last_name: data.last_name,
      email: data.email,
      phone: data.phone,
      document_type: data.document_type,
      document_number: data.document_number,
    };
  }
}
