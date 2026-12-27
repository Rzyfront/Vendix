import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Observable, finalize } from 'rxjs';

import { NoticeSoundPreferenceService } from '../../../../core/services/notice-sound-preference.service';
import { NotificationSoundPlayerService } from '../../../../core/services/notification-sound-player.service';
import {
  NotificationSoundCatalogItem,
  NotificationSoundsCatalogService,
} from '../../../../core/services/notification-sounds-catalog.service';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../shared/components/input/input.component';
import { SelectorComponent, SelectorOption } from '../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../shared/components/toggle/toggle.component';
import { formatStoreDateTime } from '../../../../shared/utils/date.util';
import { MyNoticeRules, MyNoticeRulesService, PauseLength, QuietSchedule } from './my-notice-rules.service';

/** Same default the server uses when the store chose no volume. */
const DEFAULT_VOLUME = 70;
const STORE_TONE = 'store';

const DAYS: readonly { id: number; short: string; name: string }[] = [
  { id: 1, short: 'L', name: 'Lunes' },
  { id: 2, short: 'M', name: 'Martes' },
  { id: 3, short: 'M', name: 'Miércoles' },
  { id: 4, short: 'J', name: 'Jueves' },
  { id: 5, short: 'V', name: 'Viernes' },
  { id: 6, short: 'S', name: 'Sábado' },
  { id: 0, short: 'D', name: 'Domingo' },
];

const SCOPES: SelectorOption[] = [
  { value: 'all', label: 'Todos los avisos' },
  { value: 'whatsapp', label: 'Solo WhatsApp' },
];

const keyOf = (quiet: QuietSchedule): string =>
  JSON.stringify([quiet.enabled, [...quiet.days].sort(), quiet.start, quiet.end, quiet.applies_to]);

const FACTORY_KEY = keyOf({
  enabled: false,
  days: [0, 1, 2, 3, 4, 5, 6],
  start: '21:00',
  end: '07:00',
  applies_to: 'all',
});

/**
 * QUI-1395 · «Avisos a mi manera»: pause, quiet hours and sound of the person.
 * The first two live in the account and apply to every device; the sound stays
 * on this one. The bell always keeps the notice.
 */
@Component({
  selector: 'app-my-notice-rules',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, SelectorComponent, ToggleComponent],
  templateUrl: './my-notice-rules.component.html',
})
export class MyNoticeRulesComponent {
  private readonly api = inject(MyNoticeRulesService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly player = inject(NotificationSoundPlayerService);
  private readonly storeNotices = inject(StoreSettingsFacade).notifications;
  private readonly sounds = toSignal(inject(NotificationSoundsCatalogService).getCatalog(), {
    initialValue: [] as NotificationSoundCatalogItem[],
  });
  private readonly destroyRef = inject(DestroyRef);

  protected readonly soundPreference = inject(NoticeSoundPreferenceService);
  protected readonly days = DAYS;
  protected readonly scopes = SCOPES;
  protected readonly storeTone = STORE_TONE;

  readonly rules = signal<MyNoticeRules | null>(null);
  readonly failed = signal(false);
  readonly busy = signal(false);
  /** Schedule being edited and not saved yet. */
  private readonly draft = signal<QuietSchedule | null>(null);

  // ── Quiet hours and pause ─────────────────────────────────────────────────

  /** Quiet hours or a pause, for «Enviar siempre» of WhatsApp; `null` until it loads. */
  readonly quietOn = computed(() => {
    const rules = this.rules();
    return rules && (rules.quiet.enabled || !!rules.paused_until);
  });
  protected readonly quiet = computed(() => this.draft() ?? this.rules()?.quiet ?? null);
  readonly hasUnsavedChanges = computed(() => {
    const draft = this.draft();
    const saved = this.rules()?.quiet;
    return !!draft && !!saved && keyOf(draft) !== keyOf(saved);
  });
  protected readonly nextDay = computed(() => {
    const quiet = this.quiet();
    return !!quiet?.start && !!quiet.end && quiet.end < quiet.start;
  });
  protected readonly quietError = computed(() => {
    const quiet = this.quiet();
    if (!quiet) return '';
    if (!quiet.days.length) return 'Elige al menos un día.';
    if (!quiet.start || !quiet.end) return 'Escribe las dos horas.';
    return quiet.start === quiet.end ? 'Debe empezar y terminar a horas distintas.' : '';
  });
  /** Only who has WhatsApp of Vendix, or kept those hours, chooses the channel. */
  protected readonly choosesScope = computed(
    () => !!this.rules()?.whatsapp_connected || this.rules()?.quiet.applies_to === 'whatsapp',
  );
  protected readonly pausedUntil = computed(() => {
    const rules = this.rules();
    if (!rules?.paused_until) return '';
    const { paused_until, timezone } = rules;
    const day = (value: string | Date) =>
      formatStoreDateTime(value, timezone, { day: 'numeric', month: 'numeric' });
    const time = formatStoreDateTime(paused_until, timezone, { hour: 'numeric', minute: '2-digit', hour12: true });
    return day(paused_until) === day(new Date()) ? time : `mañana, ${time}`;
  });

  // ── Sound ─────────────────────────────────────────────────────────────────

  protected readonly storeMuted = computed(() => !!this.storeNotices()?.sound_muted);
  /** The store has a general tone: without one there is nothing to replace. */
  protected readonly hasTone = computed(() => {
    const store = this.storeNotices();
    return !store || !!store.sound_id;
  });
  protected readonly volume = computed(
    () => this.soundPreference.current().volume ?? this.storeNotices()?.sound_volume ?? DEFAULT_VOLUME,
  );
  protected readonly tones = computed<SelectorOption[]>(() => [
    { value: STORE_TONE, label: 'El de la tienda' },
    ...this.sounds().map(({ id, name }) => ({ value: id, label: name })),
  ]);
  /** A tone removed from the catalog falls back to the one of the store. */
  private readonly personalTone = computed(() =>
    this.sounds().find(({ id }) => id === this.soundPreference.current().sound_id),
  );
  protected readonly tone = computed(() => this.personalTone()?.id ?? STORE_TONE);

  protected readonly isFactory = computed(() => {
    const rules = this.rules();
    return (
      !!rules && !rules.paused_until && keyOf(rules.quiet) === FACTORY_KEY && this.soundPreference.isFactory()
    );
  });

  constructor() {
    this.load();
    // The pause ends by itself while the page is open.
    effect((onCleanup) => {
      const until = this.rules()?.paused_until;
      if (!until) return;
      const timer = setTimeout(
        () => this.rules.update((rules) => rules && { ...rules, paused_until: null }),
        Math.max(0, Date.parse(until) - Date.now()),
      );
      onCleanup(() => clearTimeout(timer));
    });
    this.destroyRef.onDestroy(() => this.player.stopPreview());
  }

  load(): void {
    this.failed.set(false);
    this.api
      .mine()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rules) => this.rules.set(rules),
        error: () => this.failed.set(true),
      });
  }

  pause(length: PauseLength | null): void {
    this.save(this.api.pause(length));
  }

  /** The switch saves at once; days and hours wait for «Guardar». */
  setQuietOn(enabled: boolean): void {
    const rules = this.rules();
    if (!rules || this.busy()) return;
    const quiet = { ...rules.quiet, enabled };
    this.draft.set(null);
    this.rules.set({ ...rules, quiet });
    this.save(this.api.saveQuiet(quiet), () => this.rules.set(rules));
  }

  edit(change: Partial<QuietSchedule>): void {
    const quiet = this.quiet();
    if (quiet) this.draft.set({ ...quiet, ...change });
  }

  toggleDay(day: number): void {
    const days = this.quiet()?.days ?? [];
    this.edit({ days: days.includes(day) ? days.filter((id) => id !== day) : [...days, day] });
  }

  saveQuiet(): void {
    const quiet = this.quiet();
    if (!quiet || this.quietError()) return;
    this.save(this.api.saveQuiet(quiet), undefined, () => this.draft.set(null));
  }

  setVolume(event: Event): void {
    this.soundPreference.update({ volume: Number((event.target as HTMLInputElement).value) });
  }

  setTone(tone: string | number | null): void {
    this.soundPreference.update({ sound_id: tone && tone !== STORE_TONE ? String(tone) : null });
    this.listen();
  }

  listen(): void {
    const sound =
      this.personalTone() ?? this.sounds().find(({ id }) => id === this.storeNotices()?.sound_id);
    if (sound) this.player.preview(sound.url, this.volume());
  }

  async reset(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Volver a los ajustes de fábrica',
      message: 'Se quitan tu pausa, tu horario sin molestar y el sonido de este equipo.',
      confirmText: 'Restablecer',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.save(this.api.reset(), undefined, () => {
      this.draft.set(null);
      this.soundPreference.reset();
    });
  }

  private save(request: Observable<MyNoticeRules>, failed?: () => void, done?: () => void): void {
    if (this.busy()) return;
    this.busy.set(true);
    request
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (rules) => {
          this.rules.set(rules);
          done?.();
        },
        error: (error: unknown) => {
          failed?.();
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}
