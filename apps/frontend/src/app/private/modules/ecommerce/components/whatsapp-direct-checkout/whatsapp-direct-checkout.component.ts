import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { Observable, catchError, finalize, map, of, switchMap } from 'rxjs';

import { AuthFacade } from '../../../../../core/store';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CartService } from '../../services/cart.service';
import {
  CheckoutService,
  DeliveryOption,
  GuestCheckoutCustomer,
  WhatsappCheckoutResponse,
} from '../../services/checkout.service';
import { StoreUiService } from '../../services/store-ui.service';
import { EcommerceBookingService } from '../../services/ecommerce-booking.service';
import {
  ConfirmOutcome,
  DialogService,
} from '../../../../../shared/components/dialog/dialog.service';
import { WhatsappOrderMessageService } from '../../services/whatsapp-order-message.service';
import {
  GuestCheckoutData,
  GuestCheckoutDataModalComponent,
} from '../guest-checkout-data-modal/guest-checkout-data-modal.component';
import {
  describeGuestContact,
  forgetGuestContact,
  hasGuestNameAndPhone,
  readGuestContact,
  readGuestDraft,
  rememberGuestContact,
} from '../../utils/guest-contact-memory.util';
import { toWhatsappItems } from '../../utils/whatsapp-items.util';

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
  // r5 M1: el servidor exige el celular del invitado; la ventana no deja
  // confirmar sin uno utilizable.
  template: `<app-guest-checkout-data-modal
    [requirePhone]="true"
    (completed)="onGuestData($event)"
  />`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WhatsappDirectCheckoutComponent {
  private readonly auth = inject(AuthFacade);
  private readonly tenantFacade = inject(TenantFacade);
  private readonly cartService = inject(CartService);
  private readonly checkoutService = inject(CheckoutService);
  private readonly storeUi = inject(StoreUiService);
  private readonly bookingService = inject(EcommerceBookingService);
  private readonly message = inject(WhatsappOrderMessageService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  private readonly guestModal = viewChild(GuestCheckoutDataModalComponent);
  private awaitingGuestData = false;
  private destroyed = false;
  /**
   * r8 M1: «¿Pedir con estos datos?» abierta. Frena un segundo toque sin
   * marcar `busy` (sin spinner mientras el comprador decide) y se suelta en
   * cualquier salida de la ventana, también al cerrarla con X o Escape.
   */
  private confirmingKnown = false;

  /** Orden en curso (evita doble pedido por doble toque). */
  readonly busy = signal(false);

  constructor() {
    // La instancia viva (layout, o la página en `/cart`) atiende también la
    // barra del carrito (r4 n2).
    this.destroyRef.onDestroy(this.storeUi.registerWhatsappDirect(this));
    this.destroyRef.onDestroy(() => (this.destroyed = true));
  }

  async start(): Promise<void> {
    // r6 m2: también si otra instancia (o una ya destruida) tiene una orden
    // en vuelo: el «en curso» vive en StoreUiService.
    if (
      this.busy() ||
      this.confirmingKnown ||
      this.storeUi.whatsappOrderInFlight()
    ) {
      return;
    }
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
      // r3 m3 / r4 M1: antes de pedir con lo recordado se MUESTRA todo lo
      // que viajaría (nombre, teléfono y correo enmascarados) y se pregunta
      // «¿Eres tú?» (equipo compartido). «No soy <nombre>» lo olvida y pide
      // los datos en blanco: nunca se pide con datos de otro sin verlos.
      // E2E D1: lo que escribió en «Tus datos» del checkout de ESTA pestaña
      // es de quien está comprando ahora: manda sobre lo recordado de antes.
      // r7 m2: con nombre y celular válidos el pedido sale directo; la
      // ventana (prellenada) solo se abre si falta alguno de los dos.
      const draft = readGuestDraft();
      if (hasGuestNameAndPhone(draft)) {
        this.placeOrder(draft);
        return;
      }
      if (Object.keys(draft).length > 0) {
        this.awaitingGuestData = true;
        this.guestModal()?.open(draft);
        return;
      }
      const known = readGuestContact();
      if (hasGuestNameAndPhone(known)) {
        // r8 M1: cerrar sin elegir (X, Escape) no es «No soy …»: no se
        // olvida nada ni se abre otra ventana; el botón queda listo.
        this.confirmingKnown = true;
        let choice: ConfirmOutcome;
        try {
          choice = await this.dialog.confirmChoice({
            title: '¿Pedir con estos datos?',
            message: `Enviaremos tu pedido por WhatsApp a nombre de ${describeGuestContact(known)}.`,
            confirmText: 'Sí, soy yo',
            cancelText: `No soy ${known.first_name}`,
          });
        } finally {
          this.confirmingKnown = false;
        }
        if (choice === 'dismiss') return;
        if (choice === 'confirm') {
          this.placeOrder(known);
          return;
        }
        forgetGuestContact();
        this.awaitingGuestData = true;
        // En blanco: ni lo recordado ni lo escrito antes en esta pestaña.
        this.guestModal()?.open({ first_name: '' });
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
    if (this.storeUi.whatsappOrderInFlight()) return;
    const items = toWhatsappItems(this.cartService.cart()?.items);
    if (items.length === 0) return;
    const physical = this.cartService.hasPhysicalItems();

    this.busy.set(true);
    this.storeUi.setWhatsappOrderInFlight(true);
    // r4 m3: si la tienda SOLO ofrece recoger en tienda, el pedido sale con
    // ese método y el chat dice «Recoger en tienda» con su total. Si no (o si
    // no se pudo saber), sin dirección ni tarifa: con productos para enviar,
    // «Envío por definir» y «Total (sin envío)»; nunca un «Total» que parezca
    // final (r3 M2).
    // r6 m1: con retiro único se cotiza el retiro con la dirección de la
    // tienda (como «Recoger» en el checkout) y viaja su tarifa: el servidor
    // la recalcula y la cobra si la tienda cobra el retiro.
    const pickupOnly$: Observable<PickupDelivery | null> = physical
      ? this.checkoutService.getDeliveryOptions().pipe(
          map((response) =>
            response.success ? onlyPickupMethod(response.data) : null,
          ),
          catchError(() => of(null)),
          switchMap((pickup) => (pickup ? this.withPickupRate(pickup) : of(null))),
        )
      : of(null);

    // r5 m2: la orden NO se ata al ciclo de vida del componente. Si el
    // comprador sale de `/cart` con la orden en vuelo, la petición termina
    // igual: se abre WhatsApp, se vacía el carrito y se navega al pedido
    // (los servicios son de raíz). Abortarla dejaba una orden creada en el
    // servidor sin chat ni carrito limpio.
    pickupOnly$
      .pipe(
        switchMap((pickup) =>
          this.checkoutService
            .whatsappCheckout({
              items,
              ...(pickup ? { shipping_method_id: pickup.method_id } : {}),
              ...(pickup?.rate_id != null
                ? { shipping_rate_id: pickup.rate_id }
                : {}),
              guest_customer: this.toGuestCustomer(guest),
              ...(guest?.contact_consent !== undefined
                ? { contact_consent: guest.contact_consent }
                : {}),
              ...(guest?.smart_ads_consent !== undefined
                ? { smart_ads_consent: guest.smart_ads_consent }
                : {}),
            })
            .pipe(map((response) => ({ response, pickup }))),
        ),
        // r6 m2: se libera al terminar (éxito o error), viva o no esta
        // instancia.
        finalize(() => this.storeUi.setWhatsappOrderInFlight(false)),
      )
      .subscribe({
        next: ({ response, pickup }) => {
          this.busy.set(false);
          if (!response.success) return;
          // r7 m1: el invitado se recuerda solo con la orden ya creada (y así
          // «Sí, soy yo» renueva el plazo); un pedido rechazado no deja nada.
          if (guest) rememberGuestContact(guest);
          const options = this.messageOptions(response.data, guest);
          this.message.send(response.data, {
            ...options,
            ...(pickup
              ? { deliveryLines: ['*Entrega:* Recoger en tienda'] }
              : {}),
            pendingShipping: physical && !pickup,
          });
          this.afterOrder(response.data);
        },
        error: (err) => {
          this.busy.set(false);
          const message = extractApiErrorMessage(err);
          this.toast.error(message, 'No se pudo procesar tu pedido');
          // r5 M1: si el servidor rechaza los datos del invitado, la ventana
          // se reabre con lo escrito y el motivo, para corregir y reintentar.
          const modal = this.destroyed ? undefined : this.guestModal();
          if (guest && modal) {
            this.awaitingGuestData = true;
            modal.showServerError(message, guest);
          }
        },
      });
  }

  /**
   * r6 m1: la tarifa del retiro, cotizada con la dirección de la tienda (el
   * mismo cálculo que `preparePickupQuote` del checkout). Si no se puede
   * saber, sigue con el método solo (conducta previa: sin cobro de retiro).
   */
  private withPickupRate(pickup: DeliveryOption): Observable<PickupDelivery> {
    const methodOnly: PickupDelivery = { method_id: pickup.method_id, rate_id: null };
    return this.bookingService.getStoreAddress().pipe(
      switchMap((addr) =>
        addr
          ? this.cartService.getShippingEstimates({
              country_code: addr.country_code ?? 'CO',
              state_province: addr.state_province,
              city: addr.city,
              postal_code: addr.postal_code,
            })
          : of([]),
      ),
      map((options: Array<{ id?: number; method_id?: number }> | null) => {
        const rateId = (options ?? []).find(
          (o) => o.method_id === pickup.method_id && o.id != null,
        )?.id;
        return rateId != null
          ? { method_id: pickup.method_id, rate_id: rateId }
          : methodOnly;
      }),
      catchError(() => of(methodOnly)),
    );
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
      // Bloque «envío por definir»: la dirección va aquí (deliveryLines no se
      // usa en ese modo).
      address: addr
        ? {
            line1: addr.address_line1,
            line2: addr.address_line2 || undefined,
            city: addr.city || '',
            state: addr.state_province || '',
          }
        : undefined,
    };
  }

  private afterOrder(order: WhatsappCheckoutResponse): void {
    // El backend ya vació el carrito con sesión; aquí se refleja localmente.
    const cleared = this.cartService.clearAllCart() as Observable<unknown> | void;
    cleared?.subscribe({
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

/** Retiro en tienda del pedido directo: su método y, si se cotizó, su tarifa. */
interface PickupDelivery {
  method_id: number;
  rate_id: number | null;
}

/** El único modo de entrega de la tienda es recoger: su método; si no, null. */
function onlyPickupMethod(
  options: DeliveryOption[] | null | undefined,
): DeliveryOption | null {
  const list = options ?? [];
  if (list.length === 0 || list.some((o) => o.delivery_type !== 'pickup')) {
    return null;
  }
  return list[0];
}
