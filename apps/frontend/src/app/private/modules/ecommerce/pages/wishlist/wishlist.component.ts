import { Component, ChangeDetectionStrategy, OnInit, inject, DestroyRef, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs/operators';
import { WishlistService, Wishlist, WishlistItem } from '../../services/wishlist.service';
import { CartService } from '../../services/cart.service';
import { EcommerceProductOptionsService } from '../../services/ecommerce-product-options.service';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CurrencyPipe, CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { AppImageDirective } from '../../../../../shared/directives/app-image.directive';
import { IMAGE_DISPLAY } from '../../../../../shared/utils/image-sizes.util';

@Component({
  selector: 'app-wishlist',
  standalone: true,
  imports: [AppImageDirective, CommonModule, RouterModule, IconComponent, ButtonComponent, CurrencyPipe],
  templateUrl: './wishlist.component.html',
  styleUrls: ['./wishlist.component.scss'],
})
export class WishlistComponent implements OnInit {
  protected readonly thumbDisplay = IMAGE_DISPLAY.thumb;
  readonly wishlist = signal<Wishlist | null>(null);
  readonly is_loading = signal(true);
  readonly removing_id = signal<number | null>(null);

  private destroy_ref = inject(DestroyRef);
  private toast_service = inject(ToastService);
  private readonly product_options = inject(EcommerceProductOptionsService);

  constructor(
    private wishlist_service: WishlistService,
    private cart_service: CartService,
    private router: Router,
  ) { }

  ngOnInit(): void {
    this.loadWishlist();
  }

  loadWishlist(): void {
    this.is_loading.set(true);
    this.wishlist_service.getWishlist().subscribe({
      next: () => {
        this.is_loading.set(false);
      },
      error: () => {
        this.is_loading.set(false);
      },
    });

    this.wishlist_service.wishlist$.pipe(takeUntilDestroyed(this.destroy_ref)).subscribe((wishlist) => {
      this.wishlist.set(wishlist);
    });
  }

  removeFromWishlist(product_id: number): void {
    this.removing_id.set(product_id);
    this.wishlist_service.removeItem(product_id).pipe(
      finalize(() => {
        this.removing_id.set(null);
      })
    ).subscribe({
      next: () => this.toast_service.info('Producto eliminado de favoritos'),
    });
  }

  addToCart(item: WishlistItem): void {
    // Las adiciones se eligen en la ficha del producto.
    if (item.product && this.product_options.hasOptions(item.product_id)) {
      this.goToProduct(item.product.slug);
      return;
    }
    // Chokepoint (D3): mesa-vs-cart routing lives in `cartService.addProduct`.
    const result = this.cart_service.addProduct(
      item.product_id,
      1,
      item.product_variant_id || undefined,
    );
    if (result) {
      result.subscribe();
    }
  }

  goToProduct(slug: string): void {
    this.router.navigate(['/products', slug]);
  }

  continueShopping(): void {
    this.router.navigate(['/catalog']);
  }
}
