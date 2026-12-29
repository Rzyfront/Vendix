import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  MultiSelectorComponent,
  type MultiSelectorOption,
  SpinnerComponent,
} from '../../../../../../shared/components';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  BANK_GUIDE_ROUTE,
  BANK_GUIDE_SOURCE_PARAM,
  BANK_GUIDE_STEP_PARAM,
  GUIDE_STEP,
} from '../../interfaces/bank-guide.interface';
import { NoticeSource, NoticeSourceList, NoticeSourceUpdate, SOURCE_STATE } from '../../interfaces/notice-source.interface';
import { StoreBankAccount } from '../../interfaces/payment-center.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';

const accountLabel = (account: { name: string; bank_name: string | null; last4: string | null }): string =>
  [account.name, account.bank_name, account.last4 ? `••${account.last4}` : null].filter(Boolean).join(' · ');

const sameIds = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * QUI-1467 · «Correos que avisan»: cada correo con sus cuentas y su estado.
 * Conectar y probar se hacen en el mismo paso a paso, uno por correo.
 */
@Component({
  selector: 'app-notice-sources',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    MultiSelectorComponent,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  templateUrl: './notice-sources.component.html',
})
export class NoticeSourcesComponent {
  private readonly api = inject(PaymentAssistantService);
  private readonly center = inject(PaymentCenterService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly storeSettings = inject(StoreSettingsFacade);

  readonly canEdit = input(false);
  /** The assistant and its mail are on: notices are being read. */
  readonly receiving = input(false);
  /** The environment receives no email: nothing can arrive or be connected. */
  readonly unavailable = input(false);
  /** A new value reads the list again (the page passes its settings). */
  readonly reloadKey = input<unknown>(null);
  /** Something changed that the general settings also show. */
  readonly changed = output<void>();

  readonly STATE = SOURCE_STATE;
  readonly list = signal<NoticeSourceList | null>(null);
  readonly error = signal<string | null>(null);
  readonly working = signal(false);
  readonly editing = signal<NoticeSource | null>(null);
  readonly showEdit = signal(false);
  private readonly accounts = signal<StoreBankAccount[]>([]);
  private loads = 0;

  readonly sources = computed(() => this.list()?.sources ?? []);
  /** The stores this person manages plus the ones the mail already has: a deactivated one can be taken out. */
  readonly storeOptions = computed<MultiSelectorOption[]>(() => {
    const own = this.editing()?.stores ?? [];
    const inactive = new Set(own.filter((store) => !store.active).map((store) => store.id));
    const byId = new Map([...own, ...(this.list()?.stores ?? [])].map((store) => [store.id, store.name]));
    return [...byId].map(([id, name]) => ({ value: id, label: inactive.has(id) ? `${name} (desactivada)` : name }));
  });
  /** The store accounts plus the ones the mail already has (a closed one stays visible). */
  readonly accountOptions = computed<MultiSelectorOption[]>(() => {
    const byId = new Map([...(this.editing()?.accounts ?? []), ...this.accounts()].map((account) => [account.id, account]));
    return [...byId.values()].map((account) => ({ value: account.id, label: accountLabel(account) }));
  });

  readonly form = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(80)] }),
    bank_account_ids: new FormControl<number[]>([], { nonNullable: true }),
    store_ids: new FormControl<number[]>([], { nonNullable: true }),
  });

  constructor() {
    effect(() => {
      this.reloadKey();
      untracked(() => void this.load());
    });
  }

  async load(): Promise<void> {
    const load = ++this.loads;
    try {
      const list = await firstValueFrom(this.api.sources());
      if (load !== this.loads) return;
      this.list.set(list);
      this.error.set(null);
    } catch (error) {
      if (load === this.loads) this.error.set(extractApiErrorMessage(error) || 'No pudimos cargar tus correos.');
    }
  }

  // ---------- what each card says ----------

  accountsText(source: NoticeSource): string {
    return source.accounts.length ? source.accounts.map(accountLabel).join(', ') : 'Falta elegir a qué cuentas te pagan';
  }

  lastNoticeText(source: NoticeSource): string {
    if (!source.last_notice_at) return 'Aún no llega ningún aviso';
    const when = formatPanelDateTime(source.last_notice_at, this.storeSettings.timezone());
    return source.state === 'stale'
      ? `Último aviso: ${when}. Hace ${source.days_without_notices} días no llega ninguno: revisa el reenvío.`
      : `Último aviso: ${when}`;
  }

  storesText(source: NoticeSource): string {
    return source.stores
      .map((store) => {
        if (!store.active) return `${store.name} (desactivada)`;
        return store.assistant_on ? store.name : `${store.name} (asistente apagado)`;
      })
      .join(', ');
  }

  canChange(source: NoticeSource): boolean {
    return this.canEdit() && source.can_edit;
  }

  // ---------- connect and test: the same step by step, one per mail ----------

  /** Continues where it was left. */
  connect(source: NoticeSource): void {
    this.openGuide(source.id);
  }

  test(source: NoticeSource): void {
    this.openGuide(source.id, GUIDE_STEP.test);
  }

  async add(email?: string): Promise<void> {
    if (!this.canEdit() || this.working()) return;
    // The first one is created by the step by step itself, when the mail is written.
    if (!this.sources().length && !email) {
      this.openGuide(undefined, GUIDE_STEP.bank);
      return;
    }
    await this.run(async () => {
      const source = await firstValueFrom(this.api.createSource(email ? { email } : {}));
      this.openGuide(source.id, GUIDE_STEP.bank);
    }, 'No se pudo agregar el correo.');
  }

  private openGuide(id: number | undefined, step?: number): void {
    void this.router.navigate([BANK_GUIDE_ROUTE], {
      queryParams: {
        ...(id && { [BANK_GUIDE_SOURCE_PARAM]: id }),
        ...(step && { [BANK_GUIDE_STEP_PARAM]: step }),
      },
    });
  }

  // ---------- change ----------

  edit(source: NoticeSource): void {
    this.editing.set(source);
    this.form.reset({ name: source.name, bank_account_ids: [...source.bank_account_ids], store_ids: [...source.store_ids] });
    this.showEdit.set(true);
    void this.loadAccounts();
  }

  async save(): Promise<void> {
    const source = this.editing();
    this.form.markAllAsTouched();
    if (!source || !this.canChange(source) || this.form.invalid) return;
    if (this.storeOptions().length && !this.form.controls.store_ids.value.length) {
      this.toast.error('Elige al menos una tienda.');
      return;
    }
    const changes = this.pendingChanges(source);
    if (!Object.keys(changes).length) {
      this.showEdit.set(false);
      return;
    }
    await this.run(async () => {
      await firstValueFrom(this.api.updateSource(source.id, changes));
      this.showEdit.set(false);
      this.toast.success('Correo actualizado');
      this.changed.emit();
    }, 'No se pudo guardar el correo.');
  }

  /** What the person edited and has not saved. */
  private pendingChanges(source: NoticeSource): NoticeSourceUpdate {
    const value = this.form.getRawValue();
    const accountIds = value.bank_account_ids.map(Number);
    const storeIds = value.store_ids.map(Number);
    return {
      ...(value.name.trim() !== source.name && { name: value.name.trim() }),
      ...(!sameIds(accountIds, source.bank_account_ids) && { bank_account_ids: accountIds }),
      ...(this.storeOptions().length && !sameIds(storeIds, source.store_ids) && { store_ids: storeIds }),
    };
  }

  /** The step by step of this mail, at the step where it is written. */
  async changeEmail(source: NoticeSource): Promise<void> {
    if (Object.keys(this.pendingChanges(source)).length) {
      const leave = await this.dialog.confirm({
        title: 'Tienes cambios sin guardar',
        message: 'Si sigues a cambiar el correo, se pierde lo que editaste aquí. Para conservarlo, vuelve y toca «Guardar».',
        confirmText: 'Seguir sin guardar',
        cancelText: 'Volver',
      });
      if (!leave) return;
    }
    this.showEdit.set(false);
    this.openGuide(source.id, GUIDE_STEP.mail);
  }

  async copyAddress(source: NoticeSource): Promise<void> {
    try {
      await navigator.clipboard.writeText(source.mailbox_address);
      this.toast.success('Dirección copiada');
    } catch {
      this.toast.error('No se pudo copiar. Selecciona la dirección y cópiala a mano.');
    }
  }

  async rotate(source: NoticeSource): Promise<void> {
    if (!this.canChange(source) || this.working()) return;
    const ok = await this.dialog.confirm({
      title: 'Cambiar la dirección',
      message: `La dirección actual de «${source.name}» dejará de recibir avisos en este momento. Tendrás que poner la nueva en el reenvío de ese correo. Los demás correos siguen igual.`,
      confirmText: 'Cambiar dirección',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!ok) return;
    await this.run(async () => {
      const { address } = await firstValueFrom(this.api.rotateMailbox(source.id));
      this.editing.update((current) => current && { ...current, mailbox_address: address });
      this.toast.success('Dirección cambiada. Actualiza el reenvío en ese correo.');
      this.changed.emit();
    }, 'No se pudo cambiar la dirección.');
  }

  async togglePause(source: NoticeSource): Promise<void> {
    if (!this.canChange(source)) return;
    const paused = source.state !== 'paused';
    await this.run(async () => {
      await firstValueFrom(this.api.updateSource(source.id, { paused }));
      this.toast.success(paused ? 'Correo en pausa: sus avisos no se usan' : 'Correo activo de nuevo');
      this.changed.emit();
    }, 'No se pudo guardar el cambio.');
  }

  async remove(source: NoticeSource): Promise<void> {
    if (!this.canChange(source) || this.working()) return;
    const others = source.stores.length > 1 ? ` Deja de avisar a ${this.storesText(source)}.` : '';
    const ok = await this.dialog.confirm({
      title: `Quitar «${source.name}»`,
      message: `Sus avisos dejan de valer desde este momento.${others} Los demás correos siguen igual y los pagos que ya validó no cambian.`,
      confirmText: 'Quitar correo',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!ok) return;
    await this.run(async () => {
      await firstValueFrom(this.api.removeSource(source.id));
      this.toast.success('Correo quitado');
      this.changed.emit();
    }, 'No se pudo quitar el correo.');
  }

  /** One change at a time; the list is read again after each one. */
  private async run(change: () => Promise<void>, failure: string): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    try {
      await change();
      await this.load();
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || failure);
    } finally {
      this.working.set(false);
    }
  }

  private async loadAccounts(): Promise<void> {
    try {
      this.accounts.set(await firstValueFrom(this.center.bankAccounts()));
    } catch {
      this.toast.error('No pudimos cargar tus cuentas. Vuelve a abrir esta ventana.');
    }
  }
}
