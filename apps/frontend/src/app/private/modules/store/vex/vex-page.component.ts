import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { map } from 'rxjs';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../shared/components/modal/modal.component';
import { PanelVoiceSelectorComponent } from '../../../../shared/components/panel-voice-selector/panel-voice-selector.component';
import { SelectorComponent } from '../../../../shared/components/selector/selector.component';
import { SettingToggleComponent } from '../../../../shared/components/setting-toggle/setting-toggle.component';
import { PanelVoicePreferencesService } from '../../../../core/services/panel-voice-preferences.service';
import {
  VOICE_SENSITIVITIES,
  isVoiceSensitivity,
} from '../../../../core/services/voice-activity-detector';
import { VexChatsSidebarComponent } from './components/vex-chats-sidebar/vex-chats-sidebar.component';
import { VexLogSidebarComponent } from './components/vex-log-sidebar/vex-log-sidebar.component';
import { VexComposerComponent } from './components/vex-composer/vex-composer.component';
import { VexTitleEditorComponent } from './components/vex-title-editor/vex-title-editor.component';
import { VexThreadComponent } from './components/vex-thread/vex-thread.component';
import { VexWelcomeComponent } from './components/vex-welcome/vex-welcome.component';
import { VexChatStore } from './state/vex-chat.store';
import { VexLogStore } from './state/vex-log.store';
import { VexLiveStore } from './state/vex-live.store';
import { VexPresenceStore } from './state/vex-presence.store';
import { VexMediaDockComponent } from './components/vex-media-dock/vex-media-dock.component';
import { VexMediaDockService } from './services/vex-media-dock.service';
import { VexHelpComponent } from './components/vex-help/vex-help.component';
import { TourModalComponent } from '../../../../shared/components/tour/tour-modal/tour-modal.component';
import { TourService } from '../../../../shared/components/tour/services/tour.service';
import { VEX_TOUR_CONFIG } from '../../../../shared/components/tour/configs/vex-tour.config';
import { VEX_COPY } from './vex-copy';
import { UiScaleService } from '../../../../core/services/ui-scale.service';
import { ReadingPreferencesService } from '../../../../core/services/reading-preferences.service';
import { PanelHistoryService } from '../../../../shared/services/panel-history.service';

const DESKTOP_QUERY = '(min-width: 1024px)';
function isDesktop(): boolean {
  try {
    return (
      typeof window !== 'undefined' && window.matchMedia(DESKTOP_QUERY).matches
    );
  } catch {
    return false;
  }
}

@Component({
  selector: 'vendix-vex-page',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ModalComponent,
    PanelVoiceSelectorComponent,
    SelectorComponent,
    SettingToggleComponent,
    FormsModule,
    VexChatsSidebarComponent,
    VexLogSidebarComponent,
    VexComposerComponent,
    VexThreadComponent,
    VexWelcomeComponent,
    VexTitleEditorComponent,
    VexHelpComponent,
    VexMediaDockComponent,
    TourModalComponent,
  ],
  providers: [VexChatStore, VexLogStore, VexLiveStore, VexPresenceStore, VexMediaDockService],
  template: `
    <div
      class="h-dvh w-full flex overflow-hidden bg-background text-text-primary"
    >
      @if (!chats_collapsed()) {
        <div
          class="fixed inset-0 bg-text-primary/40 z-30 lg:hidden"
          (click)="chats_collapsed.set(true)"
        ></div>
      }
      @if (!log_collapsed()) {
        <div
          class="fixed inset-0 bg-text-primary/40 z-30 lg:hidden"
          (click)="log_collapsed.set(true)"
        ></div>
      }

      <div
        [class]="
          chats_collapsed()
            ? 'hidden lg:flex shrink-0'
            : 'fixed inset-y-0 left-0 z-40 flex lg:static lg:z-auto shrink-0'
        "
        data-tour="vex-chats"
      >
        <vendix-vex-chats-sidebar
          [(collapsed)]="chats_collapsed"
          (conversationSelected)="onConversationSelected()"
        />
      </div>

      <main
        class="relative flex-1 min-w-0 flex flex-col"
        (dragenter)="onDragEnter($event)"
        (dragover)="onDragOver($event)"
        (dragleave)="onDragLeave($event)"
        (drop)="onDrop($event)"
      >
        @if (dragging()) {
          <div
            class="absolute inset-3 z-30 rounded-3xl border-2 border-dashed border-primary bg-primary/10 flex flex-col items-center justify-center gap-2 pointer-events-none text-primary"
            role="status"
          >
            <app-icon name="upload" [size]="32"></app-icon>
            <span class="text-sm font-semibold">{{ copy.drop_to_attach }}</span>
          </div>
        }
        <div
          class="absolute inset-0 pointer-events-none"
          style="background: radial-gradient(ellipse 60% 50% at 50% 45%, rgba(var(--color-primary-rgb),0.18), transparent 70%), radial-gradient(ellipse 40% 35% at 60% 60%, rgba(var(--color-accent-rgb),0.12), transparent 70%)"
          aria-hidden="true"
        ></div>

        <header class="relative z-10 h-14 shrink-0 flex items-center gap-2 px-2">
          <button
            type="button"
            class="lg:hidden w-10 h-10 rounded-full flex items-center justify-center text-text-secondary hover:text-text-primary"
            [attr.aria-label]="copy.open_chats"
            data-tour="vex-chats-button"
            aria-controls="vex-chats-panel"
            [attr.aria-expanded]="!chats_collapsed()"
            (click)="openChats()"
          >
            <app-icon name="menu" [size]="20"></app-icon>
          </button>
          <button
            type="button"
            (click)="panelHistory.back('/admin/dashboard')"
            class="min-h-10 px-3 rounded-full flex items-center gap-2 text-sm text-text-secondary hover:text-text-primary"
            [attr.aria-label]="copy.back_aria"
          >
            <app-icon name="arrow-left" [size]="18"></app-icon>
            <span class="hidden sm:inline">{{ copy.back }}</span>
          </button>
          <div class="flex-1 min-w-0 flex items-center justify-center gap-3">
            @if (renaming_title() && header_conversation(); as current) {
              <div class="w-full max-w-md">
                <vendix-vex-title-editor
                  [value]="current.title"
                  (saved)="onTitleSaved(current.id, $event)"
                  (cancelled)="onTitleDone()"
                />
              </div>
            } @else if (header_conversation(); as current) {
              <button
                #titleButton
                type="button"
                class="group min-h-10 min-w-0 px-3 rounded-full flex items-center gap-2 text-sm text-text-secondary hover:text-text-primary hover:bg-text-primary/5"
                [attr.aria-label]="copy.rename_aria(current.title)"
                [attr.title]="copy.rename"
                (click)="renaming_title.set(true)"
              >
                <span class="truncate">{{ current.title }}</span>
                <app-icon name="pencil" [size]="14" class="shrink-0 opacity-60 group-hover:opacity-100" />
              </button>
            }
            <!-- Presence (pensando / voz / silencio) lives only above the
                 composer: repeating it here broke the header on phones. -->
          </div>
          <app-button
            variant="ghost"
            size="md"
            customClasses="!w-10 !h-10 !px-0 !rounded-full text-text-secondary"
            ariaLabel="Elegir voz de lectura"
            (clicked)="voice_settings_open.set(true)"
          >
            <app-icon slot="icon" name="volume-2" [size]="20"></app-icon>
          </app-button>
          <app-button
            variant="ghost"
            size="md"
            customClasses="!w-10 !h-10 !px-0 !rounded-full text-text-secondary"
            [ariaLabel]="helpCopy.open_aria"
            (clicked)="help_open.set(true)"
          >
            <app-icon slot="icon" name="help-circle" [size]="20"></app-icon>
          </app-button>
          <button
            type="button"
            class="relative lg:hidden w-10 h-10 rounded-full flex items-center justify-center text-text-secondary hover:text-text-primary"
            [class]="log.highlight() ? 'ring-2 ring-primary' : ''"
            [attr.aria-label]="copy.open_log_pending(log.pending_count())"
            data-tour="vex-log-button"
            aria-controls="vex-log-panel"
            [attr.aria-expanded]="!log_collapsed()"
            (click)="openLog()"
          >
            <app-icon name="notebook-pen" [size]="20"></app-icon>
            @if (log.pending_count() > 0) {
              <span
                class="absolute top-0.5 right-0.5 min-w-4 h-4 px-1 rounded-full bg-primary text-on-primary text-xs leading-4 text-center"
                [class]="log.highlight() ? 'animate-pulse motion-reduce:animate-none' : ''"
                data-testid="vex-log-pending-badge"
                aria-hidden="true"
              >
                {{ log.pending_count() }}
              </span>
            }
          </button>
        </header>

        <!-- Single composer instance across welcome <-> thread so switching or
             creating a conversation never destroys recording/playback state.
             Empty state: on a phone the welcome scrolls and the composer stays
             at the bottom; on desktop the block stays centered. -->
        <div
          class="relative z-10 flex-1 min-h-0 flex flex-col"
          [class.lg:justify-center]="!store.active_conversation()"
        >
          @if (store.active_conversation()) {
            <div class="flex-1 min-h-0">
              <vendix-vex-thread />
            </div>
          } @else {
            <div
              class="max-lg:flex-1 min-h-0 overflow-y-auto overscroll-contain"
              data-testid="vex-welcome-scroll"
            >
              <div
                class="min-h-full max-w-3xl mx-auto w-full px-4 flex flex-col justify-center"
              >
                <div class="pt-2 pb-6 md:pb-8">
                  <vendix-vex-welcome (helpRequested)="help_open.set(true)" />
                </div>
              </div>
            </div>
          }
          <div
            class="shrink-0 max-w-3xl mx-auto w-full px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
            [class.pt-3]="!store.active_conversation()"
            [class.lg:pb-16]="!store.active_conversation()"
            data-tour="vex-composer"
          >
            <vendix-vex-composer />
          </div>
        </div>
      </main>

      <div
        [class]="
          log_collapsed()
            ? 'hidden lg:flex shrink-0'
            : 'fixed inset-y-0 right-0 z-40 flex lg:static lg:z-auto shrink-0'
        "
        data-tour="vex-log"
      >
        <vendix-vex-log-sidebar [(collapsed)]="log_collapsed" />
      </div>
    </div>
    <vendix-vex-media-dock />
    <vendix-vex-help [(isOpen)]="help_open" (tourRequested)="tour_open.set(true)" />
    <app-modal
      [isOpen]="voice_settings_open()"
      size="md"
      [dialog]="true"
      title="Voz de lectura en este equipo"
      [showCloseButton]="true"
      (cancel)="voice_settings_open.set(false)"
    >
      <app-icon slot="header" name="volume-2" [size]="20" class="text-primary" />
      <p class="text-sm text-text-secondary mb-4">
        Elige cómo quieres escuchar las respuestas de Vex y Vexi en este navegador.
        Esta preferencia es tuya y se guarda solo en este equipo.
      </p>
      <app-panel-voice-selector ariaLabel="Modo de voz de lectura en Vex" />
      <app-setting-toggle
        label="Sonido y vibración al hablarle a Vex"
        description="Un aviso corto cuando ya puedes hablar y otro cuando termina de grabar."
        [ngModel]="voicePrefs.cues()"
        (ngModelChange)="voicePrefs.setCues($event)"
      />
      <app-selector
        class="block mt-3"
        size="sm"
        [label]="liveCopy.sensitivity_label"
        [helpText]="liveCopy.sensitivity_help"
        [options]="sensitivityOptions"
        [value]="voicePrefs.sensitivity()"
        (valueChange)="onSensitivity($event)"
      />
      <app-button slot="footer" variant="primary" (clicked)="voice_settings_open.set(false)">
        Listo
      </app-button>
    </app-modal>
    <app-tour-modal [(isOpen)]="tour_open" [tourConfig]="tourConfig"></app-tour-modal>
  `,
})
export class VexPageComponent {
  readonly store = inject(VexChatStore);
  /** Bitácora: its pending count also shows on the header button (the rail is desktop-only). */
  protected readonly log = inject(VexLogStore);
  private readonly tours = inject(TourService);
  protected readonly copy = VEX_COPY.page;
  protected readonly helpCopy = VEX_COPY.help;
  protected readonly liveCopy = VEX_COPY.live;
  protected readonly sensitivityOptions = VOICE_SENSITIVITIES.map((value) => ({
    value,
    label: VEX_COPY.live.sensitivity[value],
  }));
  protected readonly tourConfig = VEX_TOUR_CONFIG;
  /** Selector de voz de lectura de Vex/Vexi en este equipo (QUI-1298). */
  readonly voice_settings_open = signal(false);
  protected readonly voicePrefs = inject(PanelVoicePreferencesService);
  /** «¿Cómo funciona Vex?» */
  readonly help_open = signal(false);
  /** Guided tour: opens by itself only on the first visit. */
  readonly tour_open = signal(false);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  /** `:id` of `/admin/vex/c/:id`; `null` on `/admin/vex`. */
  private readonly route_id = toSignal(
    this.route.paramMap.pipe(map((params) => params.get('id'))),
    { initialValue: this.route.snapshot.paramMap.get('id') },
  );

  /**
   * Both panels start collapsed on every visit, at any viewport. Nothing is
   * stored: within the visit they open and close freely.
   */
  readonly chats_collapsed = signal<boolean>(true);
  readonly log_collapsed = signal<boolean>(true);

  private readonly composer = viewChild(VexComposerComponent);
  readonly dragging = signal(false);
  private drag_depth = 0;

  /** Open conversation that already exists on the server (the only one that can be renamed). */
  readonly header_conversation = computed(() => {
    const conversation = this.store.active_conversation();
    return conversation && !conversation.local ? conversation : null;
  });
  readonly renaming_title = signal(false);
  private readonly title_button = viewChild<ElementRef<HTMLButtonElement>>('titleButton');
  private readonly injector = inject(Injector);

  protected readonly panelHistory = inject(PanelHistoryService);

  constructor() {
    // QUI-1229: Vex vive fuera del layout de tienda; sigue el tamaño elegido.
    inject(UiScaleService).applyWhile(inject(DestroyRef));
    inject(ReadingPreferencesService).applyWhile(inject(DestroyRef));
    // QUI-1374: Vex vive fuera del layout de tienda, pero es parte del mismo camino.
    this.panelHistory.attach('store', inject(DestroyRef));

    // QUI-1447: another screen can open Vex with a question already written.
    const draft: unknown = this.router.getCurrentNavigation()?.extras.state?.['vexDraft'];
    if (typeof draft === 'string' && draft) afterNextRender(() => this.composer()?.prefill(draft));

    // First visit only: completing or skipping it is remembered per user.
    afterNextRender(() => {
      if (this.tours.canShowTour(VEX_TOUR_CONFIG.id)) this.tour_open.set(true);
    });
    // Switching conversation drops a half-edited header title.
    effect(() => {
      this.store.active_id();
      untracked(() => this.renaming_title.set(false));
    });
    // URL -> store: first load, reload, back/forward and shared links.
    effect(() => {
      const id = this.route_id();
      untracked(() => {
        this.store.openFromRoute(id);
        // An id the store refused (not a number) leaves the URL stale.
        const active = this.store.route_id();
        if (id !== null && active !== id && this.store.active_id() !== id) {
          this.navigateTo(active, true);
        }
      });
    });
    // Store -> URL: picking, creating, deleting or a missing conversation.
    effect(() => {
      const active = this.store.route_id();
      untracked(() => {
        if (active === this.route_id()) {
          this.store.takeReplaceNavigation();
          return;
        }
        this.navigateTo(active, this.store.takeReplaceNavigation());
      });
    });
  }

  onSensitivity(value: string | number | null): void {
    if (isVoiceSensitivity(value)) this.voicePrefs.setSensitivity(value);
  }

  async onTitleSaved(id: string, title: string): Promise<void> {
    this.onTitleDone();
    await this.store.renameConversation(id, title);
  }

  /** Closes the header editor and returns focus to the title button. */
  onTitleDone(): void {
    this.renaming_title.set(false);
    afterNextRender(() => this.title_button()?.nativeElement.focus(), {
      injector: this.injector,
    });
  }

  private navigateTo(id: string | null, replaceUrl: boolean): void {
    void this.router.navigate(id ? ['/admin/vex/c', id] : ['/admin/vex'], {
      replaceUrl,
    });
  }

  private hasFiles(event: DragEvent): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files');
  }

  private canDrop(): boolean {
    return this.composer()?.can_attach() ?? false;
  }

  onDragEnter(event: DragEvent): void {
    if (!this.hasFiles(event)) return;
    event.preventDefault();
    this.drag_depth++;
    if (this.canDrop()) this.dragging.set(true);
  }

  onDragOver(event: DragEvent): void {
    if (!this.hasFiles(event)) return;
    // Required for the drop event to fire.
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = this.canDrop() ? 'copy' : 'none';
    }
  }

  onDragLeave(event: DragEvent): void {
    if (!this.hasFiles(event)) return;
    this.drag_depth = Math.max(0, this.drag_depth - 1);
    if (this.drag_depth === 0) this.dragging.set(false);
  }

  onDrop(event: DragEvent): void {
    if (!this.hasFiles(event)) return;
    event.preventDefault();
    this.drag_depth = 0;
    this.dragging.set(false);
    if (!this.canDrop()) return;
    this.composer()?.addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  openChats(): void {
    this.log_collapsed.set(true);
    this.chats_collapsed.set(false);
  }

  openLog(): void {
    this.chats_collapsed.set(true);
    this.log_collapsed.set(false);
  }

  onConversationSelected(): void {
    if (!isDesktop()) this.chats_collapsed.set(true);
  }
}
