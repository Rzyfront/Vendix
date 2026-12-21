import { Injectable, computed, signal } from '@angular/core';
import { Subject } from 'rxjs';

/**
 * QUI-1290 (decisión de Rafael): la acción rápida de agregar dice siempre
 * «Agregar a la orden», en restaurantes y en comercios.
 */
export const ADD_TO_ORDER_LABEL = 'Agregar a la orden';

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
