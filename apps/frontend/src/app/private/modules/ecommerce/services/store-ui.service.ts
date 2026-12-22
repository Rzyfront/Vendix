import { Injectable, Signal, computed, signal, untracked } from '@angular/core';
import { Subject } from 'rxjs';

/**
 * QUI-1290 (decisión de Rafael): la acción rápida de agregar dice siempre
 * «Agregar a la orden», en restaurantes y en comercios.
 */
export const ADD_TO_ORDER_LABEL = 'Agregar a la orden';

/** El pedido directo por WhatsApp vivo (`app-whatsapp-direct-checkout`). */
export interface WhatsappDirectHost {
    start(): void | Promise<void>;
    readonly busy: Signal<boolean>;
}

/**
 * Coordina interacciones de UI globales del layout store-ecommerce.
 *
 * Nota Zoneless/Signals: `open_auth_modal_subject` es un Subject con payload
 * ('login' | 'register' | 'forgot') que opera como event bus (pub/sub) — caso
 * legitimo segun el skill `vendix-zoneless-signals` (no es estado UI). Se
 * conserva intencionalmente como Subject, no se migra a signal.
 */
@Injectable({
    providedIn: 'root',
})
export class StoreUiService {
    private readonly open_auth_modal_subject = new Subject<
        'login' | 'register' | 'forgot'
    >();
    readonly openAuthModal$ = this.open_auth_modal_subject.asObservable();

    openLoginModal(): void {
        this.open_auth_modal_subject.next('login');
    }

    openRegisterModal(): void {
        this.open_auth_modal_subject.next('register');
    }

    openForgotModal(): void {
        this.open_auth_modal_subject.next('forgot');
    }

    /** Alto de cada barra fija inferior viva. Al navegar conviven dos un instante. */
    private readonly bottom_bars = signal<ReadonlyMap<object, number>>(new Map());

    /** Alto (px) que la barra fija inferior le quita al final de la página. */
    readonly bottom_bar_height = computed(() =>
        Math.max(0, ...this.bottom_bars().values()),
    );

    /**
     * ¿El detalle abierto es un servicio con reserva? Con el carrito vacío la
     * barra del pedido no sale en ese detalle (se agenda, no se pide).
     * `null` = aún no se sabe (el producto está cargando o no hay detalle):
     * con el carrito vacío la barra espera, para no aparecer y desaparecer.
     * Lo escribe el detalle al cargar el producto y lo limpia al salir.
     */
    private readonly product_detail_bookable_state = signal<boolean | null>(null);
    readonly product_detail_bookable = this.product_detail_bookable_state.asReadonly();

    setProductDetailBookable(bookable: boolean | null): void {
        this.product_detail_bookable_state.set(bookable);
    }

    /**
     * PR #2011 r4 n2: un solo pedido directo por WhatsApp (y un solo modal
     * de datos del invitado) montado a la vez: el del layout o, en `/cart`,
     * el de la página. El vivo se registra aquí y la barra del carrito lo
     * usa por este medio.
     */
    private readonly whatsapp_direct = signal<WhatsappDirectHost | null>(null);

    /**
     * PR #2011 r6 m2: una orden por WhatsApp en vuelo, de quien sea. Vive en
     * el servicio (raíz), no en la instancia que la envió: si esa instancia
     * se destruye (salir de `/cart`) la orden sigue «en curso» hasta que
     * responde, y ninguna otra instancia ni la barra crean otra.
     */
    private readonly whatsapp_order_in_flight = signal(false);

    /** Una orden por WhatsApp se está creando ahora mismo. */
    readonly whatsappOrderInFlight = this.whatsapp_order_in_flight.asReadonly();

    /** Hay un pedido por WhatsApp en curso (deshabilita sus botones). */
    readonly whatsappDirectBusy = computed(
        () =>
            this.whatsapp_order_in_flight() ||
            (this.whatsapp_direct()?.busy() ?? false),
    );

    /** `true` al enviar la orden por WhatsApp; `false` al terminar (éxito o error). */
    setWhatsappOrderInFlight(value: boolean): void {
        this.whatsapp_order_in_flight.set(value);
    }

    /** Registra el pedido directo vivo; devuelve cómo darlo de baja. */
    registerWhatsappDirect(host: WhatsappDirectHost): () => void {
        untracked(() => this.whatsapp_direct.set(host));
        return () => {
            if (untracked(this.whatsapp_direct) === host) {
                this.whatsapp_direct.set(null);
            }
        };
    }

    /** «Finalizar por WhatsApp»: crea la orden y abre el chat de la tienda. */
    startWhatsappDirect(): void {
        void this.whatsapp_direct()?.start();
    }

    setBottomBarHeight(bar: object, height: number): void {
        if ((this.bottom_bars().get(bar) ?? 0) === height) return;
        this.bottom_bars.update((bars) => {
            const next = new Map(bars);
            if (height > 0) next.set(bar, height);
            else next.delete(bar);
            return next;
        });
    }
}
