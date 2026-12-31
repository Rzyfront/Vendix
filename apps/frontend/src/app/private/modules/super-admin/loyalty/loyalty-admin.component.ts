import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';

import { parseApiError } from '../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  DialogService,
  InputsearchComponent,
  PaginationComponent,
  ToastService,
  ToggleComponent,
} from '../../../../shared/components';
import {
  LoyaltyAdminService,
  type LoyaltyHealth,
  type LoyaltyPlatform,
  type LoyaltyStore,
} from './loyalty-admin.service';
import { LoyaltyIssuersComponent } from './loyalty-issuers.component';

const PAGE_SIZE = 20;

interface PlatformSwitch {
  readonly key: keyof LoyaltyPlatform;
  readonly label: string;
  readonly hint: string;
  readonly turnOn: string;
  readonly turnOff: string;
}

const SWITCHES: readonly PlatformSwitch[] = [
  {
    key: 'enabled',
    label: 'Tarjeta de fidelidad en Vendix',
    hint: 'Apagada, ninguna tienda la ve.',
    turnOn: 'Las tiendas permitidas podrán verla y configurarla.',
    turnOff: 'Dejará de verse en todas las tiendas. No se borra nada.',
  },
  {
    key: 'all_stores',
    label: 'Permitir en todas las tiendas',
    hint: 'Apagado, solo la ven las tiendas permitidas abajo.',
    turnOn: 'Cualquier tienda podrá encenderla, menos las que apagues abajo.',
    turnOff: 'Solo seguirán con ella las tiendas permitidas una por una.',
  },
  {
    key: 'google',
    label: 'Guardar en Google Wallet',
    hint: 'Apagado, la tarjeta se abre con su enlace.',
    turnOn: 'Los clientes podrán guardar la tarjeta en Google Wallet.',
    turnOff: 'La tarjeta seguirá abriendo con su enlace.',
  },
  {
    key: 'mute_reward_ready',
    label: 'Silenciar «Premio listo»',
    hint: 'Encendido, el teléfono no suena cuando alguien gana un premio.',
    turnOn: 'Ese aviso dejará de sonar en todas las tiendas. El premio se sigue viendo en la tarjeta.',
    turnOff: 'Volverá a sonar cuando alguien gane un premio.',
  },
  {
    key: 'mute_reward_expiring',
    label: 'Silenciar «Premio por vencer»',
    hint: 'Encendido, no se avisa que a un premio le quedan tres días.',
    turnOn: 'Ese aviso dejará de salir en todas las tiendas. La fecha se sigue viendo en la tarjeta.',
    turnOff: 'Se volverá a avisar tres días antes de que venza un premio.',
  },
];

interface HealthRow {
  readonly label: string;
  readonly count: number;
  /** A count above zero needs someone to look. */
  readonly alert: boolean;
  readonly fine: string;
  readonly todo: string;
}

/** QUI-1492 · Súper administrador → Sistema → Tarjeta de fidelidad. */
@Component({
  selector: 'app-loyalty-admin',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    InputsearchComponent,
    LoyaltyIssuersComponent,
    PaginationComponent,
    ToggleComponent,
  ],
  template: `
    <div class="max-w-4xl space-y-4 p-4 md:space-y-6 md:p-6">
      <h1 class="text-lg font-bold text-text-primary">Tarjeta de fidelidad</h1>
      <section
        class="divide-y divide-border rounded-2xl border border-border bg-surface"
        aria-label="Interruptores de Vendix"
      >
        @for (item of switches; track item.key) {
          <div class="flex items-center gap-4 p-4 md:px-6">
            <div class="min-w-0 flex-1">
              <p class="text-sm font-semibold text-text-primary">{{ item.label }}</p>
              <p class="text-xs text-text-secondary">{{ item.hint }}</p>
            </div>
            @if (platform(); as current) {
              <app-toggle
                [ariaLabel]="item.label"
                [checked]="current[item.key]"
                [disabled]="busy()"
                (toggled)="turn(item, $event)"
              />
            }
          </div>
        }
      </section>

      @if (platform()?.enabled) {
        <section
          class="rounded-2xl border border-border bg-surface"
          aria-labelledby="loyalty-health"
          data-testid="loyalty-health"
        >
          <div class="flex items-center gap-3 border-b border-border p-4">
            <h2 id="loyalty-health" class="min-w-0 flex-1 text-sm font-bold text-text-primary">Estado</h2>
            <app-button variant="outline" size="sm" [disabled]="checking()" (clicked)="check()">
              Actualizar
            </app-button>
          </div>
          @if (healthError()) {
            <p class="p-4 text-sm text-text-primary" role="alert">{{ healthError() }}</p>
          } @else if (health()) {
            <dl class="divide-y divide-border">
              @for (row of healthRows(); track row.label) {
                <div class="flex items-center gap-4 p-4">
                  <dt class="min-w-0 flex-1">
                    <span class="block text-sm font-semibold text-text-primary">{{ row.label }}</span>
                    <span class="block text-xs text-text-secondary">{{ row.count && row.alert ? row.todo : row.fine }}</span>
                  </dt>
                  <dd
                    class="text-sm font-bold"
                    [class.text-error]="row.count > 0 && row.alert"
                    [class.text-text-primary]="row.count === 0 || !row.alert"
                  >
                    {{ row.count }}
                  </dd>
                </div>
              }
            </dl>
          } @else {
            <p class="p-4 text-sm text-text-secondary" role="status">Cargando…</p>
          }
        </section>
      }

      <section class="rounded-2xl border border-border bg-surface" aria-labelledby="loyalty-stores">
        <div class="flex flex-col gap-3 border-b border-border p-4 md:flex-row md:items-center">
          <h2 id="loyalty-stores" class="min-w-0 flex-1 text-sm font-bold text-text-primary">Tiendas</h2>
          <app-inputsearch
            class="w-full md:w-72"
            size="sm"
            placeholder="Buscar tienda"
            ariaLabel="Buscar tienda"
            (searchChange)="find($event)"
          />
        </div>
        @if (error()) {
          <div class="flex flex-wrap items-center gap-3 p-4" role="alert">
            <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        } @else if (stores(); as list) {
          <ul class="divide-y divide-border">
            @for (store of list; track store.store_id) {
              <li class="flex items-center gap-4 p-4" data-testid="loyalty-store">
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-semibold text-text-primary">{{ store.name }}</p>
                  <p class="truncate text-xs text-text-secondary">{{ store.organization_name }}</p>
                  @if (!store.enabled) {
                    <p class="text-xs text-text-secondary">La tienda no la ha encendido</p>
                  }
                </div>
                <app-toggle
                  [ariaLabel]="'Permitir en ' + store.name + ', ' + store.organization_name"
                  [checked]="store.allowed"
                  [disabled]="busy()"
                  (toggled)="allow(store, $event)"
                />
              </li>
            } @empty {
              <li class="p-4 text-sm text-text-secondary">
                {{ search() ? 'Sin resultados' : 'Busca una tienda para permitirla.' }}
              </li>
            }
          </ul>
          @if (pages() > 1) {
            <div class="border-t border-border p-4">
              <app-pagination
                [currentPage]="page()"
                [totalPages]="pages()"
                [total]="total()"
                [limit]="pageSize"
                (pageChange)="go($event)"
              />
            </div>
          }
        } @else {
          <p class="p-4 text-sm text-text-secondary" role="status">Cargando…</p>
        }
      </section>

      <app-loyalty-issuers />
    </div>
  `,
})
export class LoyaltyAdminComponent {
  private readonly api = inject(LoyaltyAdminService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly pageSize = PAGE_SIZE;
  protected readonly switches = SWITCHES;
  /** `null`: not known yet. */
  readonly platform = signal<LoyaltyPlatform | null>(null);
  readonly stores = signal<LoyaltyStore[] | null>(null);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly search = signal('');
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly pages = computed(() => Math.ceil(this.total() / PAGE_SIZE));
  readonly health = signal<LoyaltyHealth | null>(null);
  protected readonly healthError = signal('');
  protected readonly checking = signal(false);
  protected readonly healthRows = computed<HealthRow[]>(() => {
    const health = this.health();
    if (!health) return [];
    const rows: HealthRow[] = [
      {
        label: 'Ventas sin revisar',
        count: health.late_sales,
        alert: true,
        fine: 'Todas las ventas están revisadas.',
        todo: 'Tuvieron un pago, una devolución o una verificación hace más de 10 minutos y sus sellos siguen sin revisar.',
      },
      {
        label: 'Tarjetas que no cuadran',
        count: health.unbalanced_cards,
        alert: true,
        fine: 'Los sellos coinciden con el historial de cada tarjeta.',
        todo: 'Los sellos no coinciden con el historial de la tarjeta.',
      },
    ];
    if (!health.google) return rows;
    return [
      ...rows,
      {
        label: 'Google Wallet: por actualizar',
        count: health.google.waiting,
        alert: false,
        fine: 'Tarjetas con un cambio en camino a Google.',
        todo: '',
      },
      {
        label: 'Google Wallet: con fallas',
        count: health.google.stuck,
        alert: true,
        fine: 'Ninguna tarjeta falla al actualizarse.',
        todo: 'Fallaron varias veces. Revisa la cuenta de Google abajo.',
      },
      {
        label: 'Google Wallet: en espera',
        count: health.google.limited,
        alert: true,
        fine: 'Google no está frenando los envíos.',
        todo: 'Google pidió ir más despacio. Se reintenta solo.',
      },
    ];
  });
  private run = 0;

  constructor() {
    this.load();
  }

  load(): void {
    const run = ++this.run;
    const failed = (error: unknown) => {
      if (run === this.run) this.error.set(parseApiError(error).userMessage);
    };
    this.error.set('');
    if (this.platform() === null) {
      this.api
        .platform()
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (platform) => {
            this.platform.set(platform);
            this.check();
          },
          error: failed,
        });
    }
    this.api
      .stores(this.page(), PAGE_SIZE, this.search())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ stores, total }) => {
          if (run !== this.run) return;
          this.stores.set(stores);
          this.total.set(total);
        },
        error: failed,
      });
  }

  /** Only with the card on: off, there is nothing to check. */
  check(): void {
    this.health.set(null);
    this.healthError.set('');
    if (!this.platform()?.enabled) return;
    this.checking.set(true);
    this.api
      .health()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (health) => {
          this.health.set(health);
          this.checking.set(false);
        },
        error: (error: unknown) => {
          this.healthError.set(parseApiError(error).userMessage);
          this.checking.set(false);
        },
      });
  }

  find(text: string): void {
    if (text.trim() === this.search()) return;
    this.search.set(text.trim());
    this.go(1);
  }

  go(page: number): void {
    this.page.set(page);
    this.load();
  }

  /** It reaches many stores, so it asks first; canceling puts the switch back. */
  async turn(item: PlatformSwitch, on: boolean): Promise<void> {
    const paint = (value: boolean) =>
      this.platform.update((current) => current && { ...current, [item.key]: value });
    paint(on);
    const accepted = await this.dialog.confirm({
      title: item.label,
      message: on ? item.turnOn : item.turnOff,
      confirmText: on ? 'Encender' : 'Apagar',
      cancelText: 'Cancelar',
      confirmVariant: on ? 'primary' : 'danger',
    });
    if (!accepted) {
      paint(!on);
      return;
    }
    this.save(
      this.api.update({ [item.key]: on }),
      () => paint(!on),
      () => {
        // The list says which stores may use it: this switch changes that.
        if (item.key === 'all_stores') this.load();
        if (item.key === 'enabled' || item.key === 'google') this.check();
      },
    );
  }

  allow(store: LoyaltyStore, allowed: boolean): void {
    const paint = (value: boolean) =>
      this.stores.update(
        (stores) =>
          stores &&
          stores.map((row) => (row.store_id === store.store_id ? { ...row, allowed: value } : row)),
      );
    paint(allowed);
    this.save(this.api.setAllowed(store.store_id, allowed), () => paint(store.allowed));
  }

  private save(request: Observable<unknown>, undo: () => void, done?: () => void): void {
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.busy.set(false);
        done?.();
      },
      error: (error: unknown) => {
        this.busy.set(false);
        undo();
        this.toast.error(parseApiError(error).userMessage);
      },
    });
  }
}
