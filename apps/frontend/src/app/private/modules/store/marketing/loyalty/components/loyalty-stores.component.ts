import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  AlertBannerComponent,
  ButtonComponent,
  ModalComponent,
} from '../../../../../../shared/components';
import { LoyaltyEditorStore } from '../services/loyalty-editor.store';
import {
  LoyaltyService,
  type LoyaltyCandidate,
  type LoyaltyNamed,
  type LoyaltyProgramStore,
  type LoyaltyRules,
} from '../services/loyalty.service';
import { sameEarnItems, sameReward } from '../utils/loyalty-card.util';
import { LoyaltyItemsPickerComponent } from './loyalty-items-picker.component';
import { LoyaltyRewardPickerComponent, type LoyaltyRewardPick } from './loyalty-reward-picker.component';

const BLOCKED: Record<NonNullable<LoyaltyCandidate['blocked']>, string> = {
  has_program: 'Ya tiene su propia tarjeta',
  no_permission: 'No tienes permiso para configurar la fidelidad de esa tienda',
  not_available: 'La fidelidad todavía no está disponible en esa tienda',
};

const NAMES_SHOWN = 5;

interface Choice {
  store_id: number;
  name: string;
  rules: LoyaltyRules;
  /** The one asked while saving new rules. */
  while_saving: boolean;
  reward: LoyaltyRewardPick;
  reward_name: string | null;
  /** What the store has today; empty when it is being added. */
  saved?: LoyaltyProgramStore;
  earn: number[];
  earn_known: LoyaltyNamed[];
  /** What the owner store gives and what earns there: these are their match. */
  owner_reward: string | null;
  owner_earn: string | null;
}

/** The stores that share the card and the products each one uses in its place. */
@Component({
  selector: 'app-loyalty-stores',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    LoyaltyItemsPickerComponent,
    LoyaltyRewardPickerComponent,
    ModalComponent,
  ],
  template: `
    @if (shareable()) {
      <section
        class="rounded-2xl border border-border bg-surface p-4 md:p-6"
        aria-labelledby="loyalty-shared"
      >
        <h2 id="loyalty-shared" class="text-base font-bold text-text-primary">Otras tiendas</h2>
        <p class="mt-1 text-xs text-text-secondary">
          El cliente usa la misma tarjeta y reclama su premio en cualquiera de ellas.
        </p>
        <ul class="mt-2 divide-y divide-border">
          @for (store of shared(); track store.store_id) {
            <li class="flex flex-wrap items-center gap-2 py-3" data-testid="loyalty-shared-store">
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-semibold text-text-primary">{{ store.name }}</p>
                @if (!store.is_active) {
                  <p class="text-xs text-text-secondary">Tienda desactivada</p>
                } @else {
                  @if (store.reward_product; as reward) {
                    <p class="text-xs text-text-secondary">
                      Premio: {{ reward.name }}{{ reward.available ? '' : ' (ya no se vende)' }}
                    </p>
                  } @else if (editor.program()?.rules?.reward_type === 'product') {
                    <p class="text-xs text-text-secondary">Falta escoger el premio en esta tienda</p>
                  }
                  @if (editor.program()?.rules?.earn_mode === 'product' && !store.earn_products.length) {
                    <p class="text-xs text-text-secondary">
                      Falta escoger los productos que suman: sus ventas no dan sellos
                    </p>
                  }
                }
              </div>
              @if (needsItems() && store.is_active) {
                <app-button
                  variant="ghost"
                  size="sm"
                  [ariaLabel]="'Cambiar productos de ' + store.name"
                  (clicked)="edit(store)"
                >
                  Cambiar productos
                </app-button>
              }
              <app-button
                variant="ghost"
                size="sm"
                [ariaLabel]="'Quitar ' + store.name"
                (clicked)="editor.unshare(store.store_id, store.name)"
              >
                Quitar
              </app-button>
            </li>
          }
        </ul>
        <app-button variant="outline" size="sm" (clicked)="openList()">Agregar tienda</app-button>
      </section>
    }

    <app-modal [(isOpen)]="listOpen" title="Agregar tienda" size="md">
      @if (error()) {
        <app-alert-banner variant="danger" tone="token" icon="alert-triangle">
          {{ error() }}
          <app-button bannerActions variant="outline" size="sm" (clicked)="loadCandidates()">
            Reintentar
          </app-button>
        </app-alert-banner>
      } @else if (candidates(); as list) {
        <ul class="divide-y divide-border">
          @for (store of list; track store.store_id) {
            <li class="flex items-center gap-3 py-3">
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-semibold text-text-primary">{{ store.name }}</p>
                @if (store.blocked) {
                  <p class="text-xs text-text-secondary">{{ blocked[store.blocked] }}</p>
                }
              </div>
              @if (!store.blocked) {
                <app-button
                  variant="outline"
                  size="sm"
                  [ariaLabel]="'Agregar ' + store.name"
                  [disabled]="editor.busy()"
                  (clicked)="add(store)"
                >
                  Agregar
                </app-button>
              }
            </li>
          } @empty {
            <li class="py-3 text-sm text-text-secondary">No hay más tiendas para agregar.</li>
          }
        </ul>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </app-modal>

    <app-modal
      [isOpen]="choice() !== null"
      (isOpenChange)="$event || cancel()"
      [title]="'Productos en ' + (choice()?.name ?? '')"
      size="md"
      [fullScreenOnMobile]="true"
    >
      @if (choice(); as current) {
        <div class="space-y-4">
          <p class="text-sm text-text-secondary">
            Cada tienda tiene sus propios productos. Escoge los que valen lo mismo en
            {{ current.name }}.
          </p>
          @if (current.rules.reward_type === 'product') {
            <fieldset class="space-y-3">
              <legend class="mb-2 text-sm font-bold text-text-primary">Premio</legend>
              @if (current.owner_reward; as name) {
                <p class="text-xs text-text-secondary" data-testid="loyalty-owner-reward">
                  En tu tienda se gana: {{ name }}
                </p>
              }
              <app-loyalty-reward-picker
                [storeId]="current.store_id"
                [productId]="current.reward.product_id"
                [variantId]="current.reward.variant_id"
                [productName]="current.reward_name"
                (picked)="patch({ reward: $event })"
              />
            </fieldset>
          }
          @if (current.rules.earn_mode === 'product') {
            @if (current.owner_earn; as names) {
              <p class="text-xs text-text-secondary">En tu tienda suman: {{ names }}</p>
            }
            <app-loyalty-items-picker
              label="Productos que suman sello"
              [storeId]="current.store_id"
              [value]="current.earn"
              [known]="current.earn_known"
              (picked)="patch({ earn: $event })"
            />
          }
        </div>
      }
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="cancel()">Cancelar</app-button>
        <app-button [disabled]="!complete()" [loading]="sharing()" (clicked)="confirm()">
          Guardar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class LoyaltyStoresComponent {
  protected readonly editor = inject(LoyaltyEditorStore);
  private readonly api = inject(LoyaltyService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly blocked = BLOCKED;
  protected readonly listOpen = signal(false);
  protected readonly candidates = signal<LoyaltyCandidate[] | null>(null);
  protected readonly error = signal('');
  protected readonly sharing = signal(false);
  readonly choice = signal<Choice | null>(null);

  protected readonly shareable = computed(() => this.editor.editable() && !this.editor.isDraft());
  protected readonly shared = computed(
    () => this.editor.program()?.stores.filter((store) => !store.is_owner) ?? [],
  );
  protected readonly needsItems = computed(() => {
    const rules = this.editor.program()?.rules;
    return rules?.reward_type === 'product' || rules?.earn_mode === 'product';
  });
  readonly complete = computed(() => {
    const choice = this.choice();
    return (
      choice !== null &&
      (choice.rules.reward_type !== 'product' || choice.reward.product_id !== null) &&
      (choice.rules.earn_mode !== 'product' || choice.earn.length > 0)
    );
  });

  constructor() {
    // Saving new rules stops here until the store has its products.
    effect(() => {
      const request = this.editor.equivalentsRequest();
      if (!request) return;
      untracked(() => {
        const store = this.shared().find((row) => row.store_id === request.store_id);
        this.open(request.store_id, request.name, request.rules, true, store);
      });
    });
  }

  protected openList(): void {
    this.listOpen.set(true);
    this.loadCandidates();
  }

  protected loadCandidates(): void {
    const program = this.editor.program();
    if (!program) return;
    this.error.set('');
    this.candidates.set(null);
    this.api
      .candidates(program.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stores) => this.candidates.set(stores),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
  }

  /** The products of the store are asked for only when the rules use them. */
  async add({
    store_id,
    name,
    older_cards,
  }: Pick<LoyaltyCandidate, 'store_id' | 'name' | 'older_cards'>): Promise<void> {
    const program = this.editor.program();
    if (!program) return;
    if (older_cards && !(await this.editor.confirmOlderCards(name, older_cards))) return;
    if (this.needsItems()) {
      this.listOpen.set(false);
      this.open(store_id, name, program.rules, false);
      return;
    }
    const done = await this.editor.share({
      store_id,
      reward_product_id: null,
      reward_variant_id: null,
      earn_product_ids: [],
    });
    if (done) this.listOpen.set(false);
  }

  protected edit(store: LoyaltyProgramStore): void {
    const program = this.editor.program();
    if (program) this.open(store.store_id, store.name, program.rules, false, store);
  }

  protected patch(change: Partial<Choice>): void {
    this.choice.update((choice) => choice && { ...choice, ...change });
  }

  async confirm(): Promise<void> {
    const choice = this.choice();
    if (!choice || !this.complete() || this.sharing()) return;
    const by_product = choice.rules.reward_type === 'product';
    const equivalents = {
      store_id: choice.store_id,
      reward_product_id: by_product ? choice.reward.product_id : null,
      reward_variant_id: by_product ? choice.reward.variant_id : null,
      earn_product_ids: choice.rules.earn_mode === 'product' ? choice.earn : [],
    };
    if (choice.while_saving) {
      this.choice.set(null);
      this.editor.resolveEquivalents(equivalents);
      return;
    }
    if (this.changesProducts(choice)) {
      const new_reward = this.changesReward(choice);
      if (!(await this.editor.confirmNewProducts(choice.name, new_reward))) return;
    }
    this.sharing.set(true);
    if (await this.editor.share(equivalents)) this.choice.set(null);
    this.sharing.set(false);
  }

  cancel(): void {
    const while_saving = this.choice()?.while_saving;
    this.choice.set(null);
    if (while_saving) this.editor.resolveEquivalents(null);
  }

  private changesReward({ saved, reward }: Choice): boolean {
    return (
      !!saved &&
      (reward.product_id !== (saved.reward_product?.id ?? null) ||
        reward.variant_id !== (saved.reward_product?.variant_id ?? null))
    );
  }

  private changesProducts(choice: Choice): boolean {
    const { saved, earn } = choice;
    if (!saved) return false;
    const before = saved.earn_products.map(({ id }) => id);
    return (
      this.changesReward(choice) ||
      earn.length !== before.length ||
      earn.some((id) => !before.includes(id))
    );
  }

  private open(
    store_id: number,
    name: string,
    rules: LoyaltyRules,
    while_saving: boolean,
    saved?: LoyaltyProgramStore,
  ): void {
    const program = this.editor.program();
    // What changed is chosen again: the product of before does not match the new one.
    const keeps = (same: typeof sameReward) => !while_saving || (!!program && same(program.rules, rules));
    const reward = (keeps(sameReward) && saved?.reward_product) || null;
    const earn = (keeps(sameEarnItems) && saved?.earn_products) || [];
    const owned = program?.reward_product;
    this.choice.set({
      store_id,
      name,
      rules,
      while_saving,
      saved,
      reward: {
        product_id: reward?.id ?? null,
        variant_id: reward?.variant_id ?? null,
        name: reward?.name ?? null,
      },
      reward_name: reward?.name ?? null,
      earn: earn.map(({ id }) => id),
      earn_known: earn,
      owner_reward: while_saving
        ? this.editor.rewardName()
        : [owned?.name, owned?.variant_name].filter(Boolean).join(' · ') || null,
      owner_earn: this.earnNames(rules),
    });
  }

  private earnNames(rules: LoyaltyRules): string | null {
    const names = [
      ...this.editor.namesOf('products', rules.earn_product_ids),
      ...this.editor.namesOf('categories', rules.earn_category_ids),
    ].map(({ name }) => name);
    const more = names.length - NAMES_SHOWN;
    return names.slice(0, NAMES_SHOWN).join(', ') + (more > 0 ? ` y ${more} más` : '') || null;
  }
}
