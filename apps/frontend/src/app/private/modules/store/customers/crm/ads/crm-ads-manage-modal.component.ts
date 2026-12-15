import { Component, computed, effect, inject, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  ConfirmationModalComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  ScrollableTabsComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { ScrollableTab, SelectorOption } from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmAdsService } from '../shared/crm-ads.service';
import { CrmAd, CrmAdCampaign } from '../shared/crm-ads.interface';
import { adLabel, isInvalidAmount, parseInvestmentInput } from '../shared/crm.utils';

type ManageTab = 'ads' | 'campaigns';

interface AdDraft {
  campaign: string;
  /** What the owner typed; parsed with `parseInvestmentInput`. */
  investment: unknown;
}

const TABS: ScrollableTab[] = [
  { id: 'ads', label: 'Anuncios', icon: 'megaphone' },
  { id: 'campaigns', label: 'Campañas', icon: 'tag' },
];

const INVALID_AMOUNT = 'Escribe un monto de 0 o más, o déjalo vacío para quitar la inversión.';

/**
 * Management of Meta ads: assign a campaign label and a manual investment to
 * each ad, and CRUD of the campaign labels (investment is optional).
 */
@Component({
  selector: 'app-crm-ads-manage-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    ConfirmationModalComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    ScrollableTabsComponent,
    SelectorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Administrar anuncios"
      subtitle="Agrupa anuncios en campañas y registra cuánto invertiste."
      size="lg"
    >
      <div class="flex flex-col gap-4">
        <app-scrollable-tabs
          [tabs]="tabs"
          [activeTab]="tab()"
          size="sm"
          ariaLabel="Secciones de administración"
          (tabChange)="setTab($event)"
        ></app-scrollable-tabs>

        @if (error()) {
          <p class="text-sm text-error" role="alert">{{ error() }}</p>
        }

        @if (tab() === 'ads') {
          @if (ads().length === 0) {
            <p class="text-sm text-text-secondary">
              Aún no llegó ningún chat desde un anuncio. Cuando llegue, aparecerá aquí.
            </p>
          }
          <ul class="flex flex-col gap-3" role="list">
            @for (ad of ads(); track ad.id) {
              <li class="flex flex-col gap-3 rounded-2xl border border-border p-3">
                <div class="flex items-center gap-2 text-sm font-semibold text-text-primary">
                  <app-icon name="megaphone" [size]="14"></app-icon>
                  <span class="truncate">{{ label(ad) }}</span>
                  <span class="ml-auto shrink-0 text-xs font-normal text-text-secondary">
                    {{ ad.chats_count }} chat{{ ad.chats_count === 1 ? '' : 's' }}
                  </span>
                </div>
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <app-selector
                    label="Campaña"
                    placeholder="Sin campaña"
                    [options]="campaignOptions()"
                    [ngModel]="draftOf(ad).campaign"
                    (ngModelChange)="setAdDraft(ad.id, { campaign: $event ?? '' })"
                  ></app-selector>
                  <app-input
                    label="Inversión del anuncio"
                    placeholder="Sin inversión"
                    [currency]="true"
                    [ngModel]="draftOf(ad).investment"
                    [error]="adInvalid(ad) ? invalidAmount : undefined"
                    (ngModelChange)="setAdDraft(ad.id, { investment: $event })"
                  ></app-input>
                </div>
                <div class="flex justify-end">
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="!isDirty(ad) || adInvalid(ad) || busyId() === ad.id"
                    [loading]="busyId() === ad.id"
                    (clicked)="saveAd(ad)"
                  >
                    Guardar
                  </app-button>
                </div>
              </li>
            }
          </ul>
        } @else {
          <div class="flex flex-col gap-3 rounded-2xl border border-border p-3">
            <p class="text-sm font-semibold text-text-primary">
              {{ editingId() ? 'Editar campaña' : 'Nueva campaña' }}
            </p>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <app-input
                label="Nombre"
                placeholder="Ej. Black Friday"
                [maxlength]="120"
                [ngModel]="name()"
                (ngModelChange)="name.set($event ?? '')"
              ></app-input>
              <app-input
                label="Inversión de la campaña (opcional)"
                placeholder="Sin inversión"
                [currency]="true"
                [ngModel]="investment()"
                [error]="campaignInvalid() ? invalidAmount : undefined"
                (ngModelChange)="investment.set($event)"
              ></app-input>
            </div>
            <div class="flex flex-wrap justify-end gap-2">
              @if (editingId()) {
                <app-button variant="outline" size="sm" (clicked)="resetForm()">Cancelar</app-button>
              }
              <app-button
                variant="primary"
                size="sm"
                [disabled]="!name().trim() || campaignInvalid() || saving()"
                [loading]="saving()"
                (clicked)="saveCampaign()"
              >
                {{ editingId() ? 'Guardar cambios' : 'Crear campaña' }}
              </app-button>
            </div>
          </div>

          @if (campaigns().length === 0) {
            <p class="text-sm text-text-secondary">Todavía no hay campañas.</p>
          }
          <ul class="flex flex-col divide-y divide-border rounded-2xl border border-border" role="list">
            @for (campaign of campaigns(); track campaign.id) {
              <li class="flex items-center gap-3 p-3">
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-semibold text-text-primary">{{ campaign.name }}</p>
                  <p class="text-xs text-text-secondary">
                    {{ campaign.ads_count }} anuncio{{ campaign.ads_count === 1 ? '' : 's' }}
                  </p>
                </div>
                <button
                  type="button"
                  class="inline-flex h-8 w-8 items-center justify-center rounded-md text-text-secondary hover:bg-primary/10"
                  [attr.aria-label]="'Editar ' + campaign.name"
                  (click)="editCampaign(campaign)"
                >
                  <app-icon name="pencil" [size]="14"></app-icon>
                </button>
                <button
                  type="button"
                  class="inline-flex h-8 w-8 items-center justify-center rounded-md text-error hover:bg-error/10"
                  [attr.aria-label]="'Eliminar ' + campaign.name"
                  (click)="toDelete.set(campaign)"
                >
                  <app-icon name="trash-2" [size]="14"></app-icon>
                </button>
              </li>
            }
          </ul>
        }
      </div>

      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
      </div>
    </app-modal>

    <app-confirmation-modal
      [isOpen]="!!toDelete()"
      (isOpenChange)="!$event && toDelete.set(null)"
      title="Eliminar campaña"
      [message]="deleteMessage()"
      confirmText="Eliminar"
      cancelText="Cancelar"
      confirmVariant="danger"
      (confirm)="confirmDelete()"
      (cancel)="toDelete.set(null)"
    ></app-confirmation-modal>
  `,
})
export class CrmAdsManageModalComponent {
  private readonly api = inject(CrmAdsService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  /** Emitted after any change so the report can reload. */
  readonly changed = output<void>();

  protected readonly tabs = TABS;
  protected readonly invalidAmount = INVALID_AMOUNT;
  protected readonly tab = signal<ManageTab>('ads');
  protected readonly ads = signal<CrmAd[]>([]);
  protected readonly campaigns = signal<CrmAdCampaign[]>([]);
  protected readonly drafts = signal<Record<number, AdDraft>>({});
  protected readonly error = signal<string | null>(null);
  protected readonly busyId = signal<number | null>(null);
  protected readonly saving = signal(false);
  protected readonly editingId = signal<number | null>(null);
  protected readonly name = signal('');
  /** What the owner typed for the campaign investment. */
  protected readonly investment = signal<unknown>(null);
  protected readonly campaignInvalid = computed(() =>
    isInvalidAmount(parseInvestmentInput(this.investment())),
  );
  protected readonly toDelete = signal<CrmAdCampaign | null>(null);

  protected readonly campaignOptions = computed<SelectorOption[]>(() => [
    { value: '', label: 'Sin campaña' },
    ...this.campaigns().map((c) => ({ value: String(c.id), label: c.name })),
  ]);
  protected readonly deleteMessage = computed(
    () =>
      `Se eliminará «${this.toDelete()?.name ?? ''}». Sus anuncios quedan sin campaña; no se borra ningún chat.`,
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.tab.set('ads');
        this.resetForm();
        void this.load();
      });
    });
  }

  protected label(ad: CrmAd): string {
    return adLabel(ad);
  }

  protected draftOf(ad: CrmAd): AdDraft {
    return this.drafts()[ad.id] ?? this.baseDraft(ad);
  }

  protected setTab(id: string): void {
    if (id === 'ads' || id === 'campaigns') this.tab.set(id);
  }

  protected adInvalid(ad: CrmAd): boolean {
    return isInvalidAmount(parseInvestmentInput(this.draftOf(ad).investment));
  }

  protected isDirty(ad: CrmAd): boolean {
    const draft = this.draftOf(ad);
    const base = this.baseDraft(ad);
    return (
      draft.campaign !== base.campaign ||
      parseInvestmentInput(draft.investment) !== parseInvestmentInput(base.investment)
    );
  }

  protected setAdDraft(id: number, patch: Partial<AdDraft>): void {
    const ad = this.ads().find((item) => item.id === id);
    if (!ad) return;
    this.drafts.update((all) => ({ ...all, [id]: { ...this.draftOf(ad), ...patch } }));
  }

  protected async saveAd(ad: CrmAd): Promise<void> {
    const draft = this.draftOf(ad);
    const amount = parseInvestmentInput(draft.investment);
    if (isInvalidAmount(amount)) return;
    this.busyId.set(ad.id);
    this.error.set(null);
    try {
      const updated = await firstValueFrom(
        this.api.updateAd(ad.id, {
          campaign_id: draft.campaign ? Number(draft.campaign) : null,
          investment_amount: amount,
        }),
      );
      this.ads.update((list) => list.map((item) => (item.id === ad.id ? updated : item)));
      this.drafts.update((all) => {
        const { [ad.id]: _removed, ...rest } = all;
        return rest;
      });
      this.toast.success('Anuncio actualizado');
      this.changed.emit();
    } catch (e) {
      this.error.set(parseApiError(e).userMessage);
    } finally {
      this.busyId.set(null);
    }
  }

  protected editCampaign(campaign: CrmAdCampaign): void {
    this.editingId.set(campaign.id);
    this.name.set(campaign.name);
    this.investment.set(parseInvestmentInput(campaign.investment_amount));
  }

  protected resetForm(): void {
    this.editingId.set(null);
    this.name.set('');
    this.investment.set(null);
  }

  protected async saveCampaign(): Promise<void> {
    const amount = parseInvestmentInput(this.investment());
    const body = { name: this.name().trim(), investment_amount: amount };
    if (!body.name || isInvalidAmount(amount)) return;
    this.saving.set(true);
    this.error.set(null);
    try {
      const id = this.editingId();
      if (id) await firstValueFrom(this.api.updateCampaign(id, body));
      else await firstValueFrom(this.api.createCampaign(body));
      this.toast.success(id ? 'Campaña actualizada' : 'Campaña creada');
      this.resetForm();
      await this.load();
      this.changed.emit();
    } catch (e) {
      this.error.set(parseApiError(e).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  protected async confirmDelete(): Promise<void> {
    const campaign = this.toDelete();
    this.toDelete.set(null);
    if (!campaign) return;
    this.error.set(null);
    try {
      await firstValueFrom(this.api.deleteCampaign(campaign.id));
      this.toast.success('Campaña eliminada');
      if (this.editingId() === campaign.id) this.resetForm();
      await this.load();
      this.changed.emit();
    } catch (e) {
      this.error.set(parseApiError(e).userMessage);
    }
  }

  private baseDraft(ad: CrmAd): AdDraft {
    return {
      campaign: ad.campaign_id ? String(ad.campaign_id) : '',
      investment: parseInvestmentInput(ad.investment_amount),
    };
  }

  private async load(): Promise<void> {
    this.error.set(null);
    this.drafts.set({});
    try {
      const [ads, campaigns] = await Promise.all([
        firstValueFrom(this.api.ads()),
        firstValueFrom(this.api.campaigns()),
      ]);
      this.ads.set(ads);
      this.campaigns.set(campaigns);
    } catch (e) {
      this.error.set(parseApiError(e).userMessage);
    }
  }
}
