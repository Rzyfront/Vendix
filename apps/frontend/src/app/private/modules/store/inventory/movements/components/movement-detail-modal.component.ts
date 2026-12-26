import { Component, computed, inject, input, output } from '@angular/core';

// Shared Components
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
} from '../../../../../../shared/components/index';

// Interfaces
import {
  InventoryMovement,
  MovementType,
} from '../../interfaces';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { MovementOriginComponent } from './movement-origin.component';
import { isInboundMovement } from '../utils/movement-direction.util';

@Component({
  selector: 'app-movement-detail-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent, MovementOriginComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      title="Detalle del Movimiento"
      size="md"
      (closed)="onClose()"
      (isOpenChange)="isOpenChange.emit($event)"
    >
      @if (movement()) {
        <div class="space-y-6">
          <!-- Header with Type Badge -->
          <div
            class="flex items-center justify-between p-4 bg-surface-secondary rounded-xl border border-border"
          >
            <div class="flex items-center gap-3">
              <div
                class="w-12 h-12 rounded-xl flex items-center justify-center"
                [class]="getTypeColorClasses()"
              >
                <app-icon [name]="getTypeIcon()" [size]="24"></app-icon>
              </div>
              <div>
                <p class="text-sm text-text-secondary">Tipo de Movimiento</p>
                <p class="font-bold text-lg">{{ getTypeLabel() }}</p>
              </div>
            </div>
          </div>

          <!-- Orden o documento de origen (QUI-1367) -->
          @if (isLoadingOrigin()) {
            <p class="text-sm text-text-secondary" role="status">
              Buscando de dónde viene este movimiento…
            </p>
          } @else if (originFailed()) {
            <p class="text-sm text-text-secondary" role="status">
              No pudimos cargar la orden de este movimiento. Cierra y vuelve a
              abrir el detalle para intentarlo de nuevo.
            </p>
          } @else if (movement()!.origin; as origin) {
            @if (origin.order || origin.document) {
              <app-movement-origin [origin]="origin"></app-movement-origin>
            }
          }

          <!-- Product Section -->
          <div class="space-y-3">
            <h3
              class="text-sm font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-2"
            >
              <app-icon name="package" [size]="16"></app-icon>
              Producto
            </h3>
            <div class="p-4 bg-surface rounded-xl border border-border">
              <p class="font-semibold text-text-primary">
                {{ movement()!.products?.name || 'Producto desconocido' }}
              </p>
              <p class="text-sm text-text-secondary mt-1">
                SKU: {{ movement()!.products?.sku || 'N/A' }}
              </p>
              @if (movement()!.product_variants) {
                <p class="text-sm text-primary mt-1">
                  <app-icon
                    name="git-branch"
                    [size]="14"
                    class="inline mr-1"
                  ></app-icon>
                  Variante: {{ movement()!.product_variants?.sku }}
                  @if (movement()!.product_variants?.name) {
                    ({{ movement()!.product_variants?.name }})
                  }
                </p>
              }
            </div>
          </div>

          <!-- Locations Section -->
          @if (movement()!.from_location || movement()!.to_location) {
            <div class="space-y-3">
              <h3
                class="text-sm font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-2"
              >
                <app-icon name="map-pin" [size]="16"></app-icon>
                Ubicaciones
              </h3>
              <div class="p-4 bg-surface rounded-xl border border-border">
                <div class="flex items-center gap-3">
                  @if (movement()!.from_location) {
                    <div class="flex-1">
                      <p class="text-xs text-text-muted uppercase">Origen</p>
                      <p class="font-medium text-text-primary">
                        {{ movement()!.from_location?.name }}
                      </p>
                      <p class="text-xs text-text-secondary">
                        {{ movement()!.from_location?.code }}
                      </p>
                    </div>
                  }
                  @if (movement()!.from_location && movement()!.to_location) {
                    <app-icon
                      name="arrow-right"
                      [size]="20"
                      class="text-text-muted flex-shrink-0"
                    ></app-icon>
                  }
                  @if (movement()!.to_location) {
                    <div class="flex-1">
                      <p class="text-xs text-text-muted uppercase">Destino</p>
                      <p class="font-medium text-text-primary">
                        {{ movement()!.to_location?.name }}
                      </p>
                      <p class="text-xs text-text-secondary">
                        {{ movement()!.to_location?.code }}
                      </p>
                    </div>
                  }
                </div>
              </div>
            </div>
          }

          <!-- Quantity Section -->
          <div class="space-y-3">
            <h3
              class="text-sm font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-2"
            >
              <app-icon name="hash" [size]="16"></app-icon>
              Cantidad
            </h3>
            <div
              class="p-6 rounded-xl text-center"
              [class]="
                isInbound()
                  ? 'bg-success/10 border border-success/30'
                  : 'bg-error/10 border border-error/30'
              "
            >
              <p
                class="text-3xl font-bold"
                [class]="isInbound() ? 'text-success' : 'text-error'"
              >
                {{ isInbound() ? '+' : '-' }}{{ movement()!.quantity }}
              </p>
              <p class="text-sm text-text-secondary mt-1">unidades</p>
              @if (movement()!.origin?.balance; as balance) {
                <p
                  class="text-sm text-text-primary mt-3"
                  data-testid="movement-balance"
                >
                  Saldo en bodega: antes <strong>{{ balance.before }}</strong> ·
                  después <strong>{{ balance.after }}</strong>
                </p>
              }
            </div>
          </div>

          <!-- Reason & Notes Section -->
          @if (reasonText() || notesText()) {
            <div class="space-y-3">
              <h3
                class="text-sm font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-2"
              >
                <app-icon name="file-text" [size]="16"></app-icon>
                Motivo
              </h3>
              <div class="p-4 bg-surface rounded-xl border border-border">
                @if (reasonText()) {
                  <p class="font-medium text-text-primary">
                    {{ reasonText() }}
                  </p>
                }
                @if (notesText()) {
                  <p
                    class="text-sm text-text-secondary"
                    [class.mt-2]="reasonText()"
                  >
                    {{ notesText() }}
                  </p>
                }
              </div>
            </div>
          }

          <!-- Audit Section -->
          <div class="space-y-3">
            <h3
              class="text-sm font-semibold text-text-secondary uppercase tracking-wide flex items-center gap-2"
            >
              <app-icon name="users" [size]="16"></app-icon>
              Auditoría
            </h3>
            <div
              class="p-4 bg-surface rounded-xl border border-border space-y-4"
            >
              <div class="flex items-start gap-3">
                <div
                  class="w-8 h-8 bg-primary/10 rounded-full flex items-center justify-center flex-shrink-0"
                >
                  <app-icon
                    name="user"
                    [size]="16"
                    class="text-primary"
                  ></app-icon>
                </div>
                <div class="flex-1">
                  <p class="text-sm text-text-secondary">Registrado por</p>
                  <p class="font-medium text-text-primary">
                    {{ userName() }}
                  </p>
                  @if (movement()!.users?.email) {
                    <p class="text-xs text-text-muted">
                      {{ movement()!.users?.email }}
                    </p>
                  }
                  <p class="text-xs text-text-muted mt-1">
                    {{ createdAt() }}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      } @else {
        <div class="flex items-center justify-center py-12">
          <div
            class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"
          ></div>
        </div>
      }

      <!-- Footer -->
      <div
        slot="footer"
        class="flex justify-end"
      >
        <app-button
          variant="outline"
          type="button"
          (clicked)="onClose()"
          customClasses="!rounded-xl font-bold"
        >
          Cerrar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class MovementDetailModalComponent {
  readonly isOpen = input(false);
  readonly movement = input<InventoryMovement | null>(null);
  readonly isLoadingOrigin = input(false);
  readonly originFailed = input(false);

  readonly isOpenChange = output<boolean>();
  readonly close = output<void>();

  private readonly storeSettings = inject(StoreSettingsFacade);

  readonly reasonText = computed(() => {
    const movement = this.movement();
    return movement?.origin?.reason_label ?? movement?.reason ?? '';
  });

  /** El sistema repite el motivo en las notas: solo se muestran si dicen otra cosa. */
  readonly notesText = computed(() => {
    const movement = this.movement();
    return movement?.notes && movement.notes !== movement.reason
      ? movement.notes
      : '';
  });

  readonly userName = computed(() => {
    const user = this.movement()?.users;
    const name = [user?.first_name, user?.last_name].filter(Boolean).join(' ');
    return name || user?.username || 'Sistema';
  });

  readonly createdAt = computed(() => {
    const value = this.movement()?.created_at;
    return value
      ? formatPanelDateTime(value, this.storeSettings.timezone())
      : '';
  });

  private typeConfig: Record<
    MovementType,
    { label: string; icon: string; colorClass: string }
  > = {
    stock_in: {
      label: 'Entrada',
      icon: 'arrow-down-circle',
      colorClass: 'bg-green-100 text-green-700 border border-green-200',
    },
    stock_out: {
      label: 'Salida',
      icon: 'arrow-up-circle',
      colorClass: 'bg-red-100 text-red-700 border border-red-200',
    },
    transfer: {
      label: 'Transferencia',
      icon: 'repeat',
      colorClass: 'bg-purple-100 text-purple-700 border border-purple-200',
    },
    adjustment: {
      label: 'Ajuste',
      icon: 'sliders',
      colorClass: 'bg-blue-100 text-blue-700 border border-blue-200',
    },
    sale: {
      label: 'Venta',
      icon: 'shopping-cart',
      colorClass: 'bg-amber-100 text-amber-700 border border-amber-200',
    },
    return: {
      label: 'Devolución',
      icon: 'corner-down-left',
      colorClass: 'bg-cyan-100 text-cyan-700 border border-cyan-200',
    },
    damage: {
      label: 'Daño',
      icon: 'alert-triangle',
      colorClass: 'bg-error/15 text-error-700 border border-error/30',
    },
    expiration: {
      label: 'Vencimiento',
      icon: 'clock',
      colorClass: 'bg-gray-100 text-gray-700 border border-gray-200',
    },
    production: {
      label: 'Producción',
      icon: 'arrow-down-circle',
      colorClass: 'bg-teal-100 text-teal-700 border border-teal-200',
    },
    consumption: {
      label: 'Consumo de insumos',
      icon: 'arrow-up-circle',
      colorClass: 'bg-orange-100 text-orange-700 border border-orange-200',
    },
  };

  isInbound(): boolean {
    const movement = this.movement();
    if (!movement) return false;
    return isInboundMovement(movement);
  }

  getTypeLabel(): string {
    if (!this.movement()) return '';
    return (
      this.movement()!.origin?.type_label ||
      this.typeConfig[this.movement()!.movement_type]?.label ||
      this.movement()!.movement_type
    );
  }

  getTypeIcon(): string {
    if (!this.movement()) return 'help-circle';
    return (
      this.typeConfig[this.movement()!.movement_type]?.icon || 'help-circle'
    );
  }

  getTypeColorClasses(): string {
    if (!this.movement()) return 'bg-muted/10 text-muted';
    return (
      this.typeConfig[this.movement()!.movement_type]?.colorClass ||
      'bg-muted/10 text-muted'
    );
  }

  onClose(): void {
    this.close.emit();
  }
}
