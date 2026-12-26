import { Injectable, signal } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable, Subject } from 'rxjs';
import { tap } from 'rxjs/operators';
import { toObservable } from '@angular/core/rxjs-interop';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { environment } from '../../../../../environments/environment';
import { ImageSizes } from '../../../../shared/utils/image-sizes.util';

export interface WishlistItem {
    id: number;
    product_id: number;
    product_variant_id: number | null;
    added_at: string;
    product: {
        id: number;
        name: string;
        slug: string;
        base_price: number;
        final_price: number;
        sku: string | null;
        stock_quantity: number | null;
        image_url: string | null;
        image_url_sizes?: ImageSizes | null;
    };
    variant: {
        name: string;
        sku: string;
        price_override: number | null;
        /** Precio final con impuesto (contrato feat/global-final-prices). */
        final_price?: number | null;
        attributes: any;
    } | null;
}

export interface Wishlist {
    id: number;
    item_count: number;
    items: WishlistItem[];
}

@Injectable({
    providedIn: 'root',
})
export class WishlistService {
    private api_url = `${environment.apiUrl}/ecommerce/wishlist`;

    // Estado del wishlist como signal (zoneless-friendly).
    readonly wishlist = signal<Wishlist | null>(null);
    // Adaptador observable para consumidores legacy (wishlist$).
    readonly wishlist$ = toObservable(this.wishlist);

    // Eventos pub/sub para feedback UI (animaciones, toasts) — Subject legitimo.
    private readonly item_added_subject = new Subject<void>();
    private readonly item_removed_subject = new Subject<void>();
    readonly itemAdded$ = this.item_added_subject.asObservable();
    readonly itemRemoved$ = this.item_removed_subject.asObservable();

    constructor(
        private http: HttpClient,
        private domain_service: TenantFacade,
    ) { }

    private getHeaders(): HttpHeaders {
        const domainConfig = this.domain_service.getCurrentDomainConfig();
        const storeId = domainConfig?.store_id;
        return new HttpHeaders({
            'x-store-id': storeId?.toString() || '',
        });
    }

    getWishlist(): Observable<any> {
        return this.http.get(this.api_url, { headers: this.getHeaders() }).pipe(
            tap((response: any) => {
                if (response.success) {
                    this.wishlist.set(response.data);
                }
            }),
        );
    }

    addItem(product_id: number, product_variant_id?: number): Observable<any> {
        // Optimistic update: agregar al principio de la lista local inmediatamente (modo pila/LIFO)
        const current = this.wishlist();
        if (current) {
            const tempItem: WishlistItem = {
                id: Date.now(), // ID temporal
                product_id,
                product_variant_id: product_variant_id || null,
                added_at: new Date().toISOString(),
                product: {
                    id: product_id,
                    name: 'Cargando...',
                    slug: '',
                    base_price: 0,
                    final_price: 0,
                    sku: null,
                    stock_quantity: null,
                    image_url: null,
                },
                variant: null,
            };
            const updated: Wishlist = {
                ...current,
                item_count: current.item_count + 1,
                items: [tempItem, ...current.items], // Agregar al principio (stack/push)
            };
            this.wishlist.set(updated);
        }

        return this.http
            .post(this.api_url, { product_id, product_variant_id }, { headers: this.getHeaders() })
            .pipe(
                tap((response: any) => {
                    if (response.success) {
                        // Reemplazar con datos reales del backend
                        this.wishlist.set(response.data);
                        // Emit event for UI feedback
                        this.item_added_subject.next();
                    }
                }),
            );
    }

    removeItem(product_id: number): Observable<any> {
        return this.http.delete(`${this.api_url}/${product_id}`, { headers: this.getHeaders() }).pipe(
            tap((response: any) => {
                if (response.success) {
                    this.wishlist.set(response.data);
                    // Emit event for UI feedback
                    this.item_removed_subject.next();
                }
            }),
        );
    }

    checkInWishlist(product_id: number): Observable<{ success: boolean; data: { in_wishlist: boolean } }> {
        return this.http.get<{ success: boolean; data: { in_wishlist: boolean } }>(
            `${this.api_url}/check/${product_id}`,
            { headers: this.getHeaders() },
        );
    }
}
