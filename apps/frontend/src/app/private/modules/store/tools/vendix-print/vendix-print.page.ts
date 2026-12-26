import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  StickyHeaderComponent,
} from '../../../../../shared/components/index';
import type {
  StickyHeaderActionButton,
  StickyHeaderTab,
} from '../../../../../shared/components/index';
import { PrintJobsListComponent } from '../../../../../shared/components/print-issues/print-jobs-list.component';
import { VendixPrintApiService } from '../../../../../shared/services/vendix-print/vendix-print-api.service';
import { VendixPrintLiveService } from '../../../../../shared/services/vendix-print/vendix-print-live.service';
import {
  PrintAgent,
  PrintJob,
  PrintRoute,
  PrintRouteScopes,
  VENDIX_PRINT_DOWNLOAD_URL,
  VENDIX_PRINT_PERMISSIONS,
} from '../../../../../shared/services/vendix-print/vendix-print.models';
import { PrintAgentCardComponent } from './components/agent-card.component';
import { LinkAgentModalComponent } from './components/link-agent-modal.component';
import { PrintRulesComponent } from './components/print-rules.component';

type PrintTab = 'agents' | 'rules' | 'jobs';

const RECENT_JOBS = 50;

/** Configuración → Plantillas → Impresoras: descargar, vincular, probar, repartir y ver qué salió. */
@Component({
  selector: 'app-vendix-print-page',
  standalone: true,
  imports: [
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    LinkAgentModalComponent,
    PrintAgentCardComponent,
    PrintJobsListComponent,
    PrintRulesComponent,
    StickyHeaderComponent,
  ],
  template: `
    <div class="w-full space-y-4 pb-6">
      <app-sticky-header
        title="Vendix Print"
        subtitle="Imprime directo en cada impresora, sin el cuadro del navegador"
        icon="printer"
        [tabs]="tabs()"
        [activeTab]="tab()"
        [actions]="actions()"
        (tabChanged)="tab.set($any($event))"
        (actionClicked)="linking.set(true)"
      />

      @if (error(); as message) {
        <app-empty-state
          mode="error"
          title="No se pudo cargar"
          [description]="message"
          (retry)="load()"
        />
      } @else if (!loaded()) {
        <p class="py-10 text-center text-sm text-text-secondary">Cargando…</p>
      } @else {
        @switch (tab()) {
          @case ('agents') {
            @for (agent of agents(); track agent.id) {
              <app-print-agent-card [agent]="agent" [canManage]="canManage()" (changed)="load()" />
            }
            <app-card>
              <h3 class="text-base font-semibold text-text-primary">
                {{ agents().length ? 'Agregar otro equipo' : 'Empieza en tres pasos' }}
              </h3>
              <ol class="mt-3 grid gap-3 md:grid-cols-3">
                <li class="space-y-2 rounded-xl border border-border p-3">
                  <p class="text-sm font-semibold text-text-primary">1. Instala la app</p>
                  <p class="text-xs text-text-secondary">
                    Gratis, para Windows 10 y 11. Va en el PC donde están las impresoras.
                  </p>
                  @if (downloadUrl) {
                    <a
                      class="inline-flex h-10 items-center gap-1.5 rounded-xl border border-primary/25 bg-primary/10 px-3.5 text-xs font-semibold text-primary-on-tint transition hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                      [href]="downloadUrl"
                      target="_blank"
                      rel="noopener"
                      data-testid="download-link"
                    >
                      <app-icon name="download" [size]="16" /> Descargar Vendix Print
                    </a>
                  } @else {
                    <app-button size="sm" variant="outline" [disabled]="true">
                      <app-icon slot="icon" name="download" [size]="16" />
                      Descarga disponible pronto
                    </app-button>
                  }
                </li>
                <li class="space-y-2 rounded-xl border border-border p-3">
                  <p class="text-sm font-semibold text-text-primary">2. Vincula el equipo</p>
                  <p class="text-xs text-text-secondary">
                    Vendix te da un código y lo escribes en la app.
                  </p>
                  @if (canManage()) {
                    <app-button size="sm" variant="outline" (clicked)="linking.set(true)"
                      >Vincular equipo</app-button
                    >
                  }
                </li>
                <li class="space-y-2 rounded-xl border border-border p-3">
                  <p class="text-sm font-semibold text-text-primary">3. Reparte lo que se imprime</p>
                  <p class="text-xs text-text-secondary">
                    Imprime una prueba y elige qué área o caja usa cada impresora.
                  </p>
                  <app-button
                    size="sm"
                    variant="outline"
                    [disabled]="!hasPrinters()"
                    (clicked)="tab.set('rules')"
                    >Elegir impresoras</app-button
                  >
                </li>
              </ol>
            </app-card>
          }
          @case ('rules') {
            @if (hasPrinters()) {
              <app-print-rules
                [agents]="agents()"
                [routes]="routes()"
                [scopes]="scopes()"
                [canManage]="canManage()"
                (changed)="load()"
              />
            } @else {
              <app-empty-state
                icon="printer"
                title="Todavía no hay impresoras"
                description="Vincula un equipo y aquí eliges qué imprime cada una. Mientras tanto, todo se imprime como hoy."
                actionButtonText="Ir a equipos"
                (actionClick)="tab.set('agents')"
              />
            }
          }
          @case ('jobs') {
            @if (jobs().length) {
              <app-card>
                <p class="text-xs text-text-secondary">
                  Las {{ recentJobs }} más recientes. El historial se guarda 30 días.
                </p>
                <app-print-jobs-list [jobs]="jobs()" (changed)="load()" />
              </app-card>
            } @else {
              <app-empty-state
                icon="printer"
                title="Aún no hay impresiones"
                description="Aquí verás lo que Vendix Print envía a tus impresoras."
                [showActionButton]="false"
              />
            }
          }
        }
      }
    </div>
    @if (linking()) {
      <app-link-agent-modal
        [agents]="agents()"
        (check)="load()"
        (closed)="linking.set(false)"
      />
    }
  `,
})
export class VendixPrintPage {
  private readonly api = inject(VendixPrintApiService);
  private readonly auth = inject(AuthFacade);
  private readonly live = inject(VendixPrintLiveService);

  protected readonly downloadUrl = VENDIX_PRINT_DOWNLOAD_URL;
  protected readonly recentJobs = RECENT_JOBS;
  protected readonly tab = signal<PrintTab>('agents');
  protected readonly linking = signal(false);
  protected readonly loaded = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly agents = signal<PrintAgent[]>([]);
  protected readonly routes = signal<PrintRoute[]>([]);
  protected readonly scopes = signal<PrintRouteScopes>({ stations: [], cash_registers: [] });
  protected readonly jobs = signal<PrintJob[]>([]);
  private request = 0;

  protected readonly canManage = computed(() =>
    this.auth.hasPermission(VENDIX_PRINT_PERMISSIONS.MANAGE),
  );
  private readonly canPrint = computed(() =>
    this.auth.hasPermission(VENDIX_PRINT_PERMISSIONS.PRINT),
  );
  protected readonly hasPrinters = computed(() => this.agents().some((a) => a.printers.length));

  protected readonly tabs = computed<StickyHeaderTab[]>(() => [
    { id: 'agents', label: 'Equipos e impresoras', shortLabel: 'Equipos' },
    { id: 'rules', label: 'Qué imprime cada una', shortLabel: 'Reparto' },
    { id: 'jobs', label: 'Impresiones', visible: this.canPrint() },
  ]);
  protected readonly actions = computed<StickyHeaderActionButton[]>(() =>
    this.canManage() && this.agents().length
      ? [{ id: 'link', label: 'Vincular equipo', variant: 'primary', icon: 'plus' }]
      : [],
  );

  constructor() {
    inject(DestroyRef).onDestroy(this.live.watch());
    effect(() => {
      this.live.changes();
      untracked(() => void this.load());
    });
  }

  protected async load(): Promise<void> {
    const request = ++this.request;
    try {
      const [agents, routes, scopes, jobs] = await Promise.all([
        firstValueFrom(this.api.agents()),
        firstValueFrom(this.api.routes()),
        firstValueFrom(this.api.routeScopes()),
        this.canPrint() ? firstValueFrom(this.api.jobs(RECENT_JOBS)) : [],
      ]);
      if (request !== this.request) return;
      this.agents.set(agents);
      this.routes.set(routes);
      this.scopes.set(scopes);
      this.jobs.set(jobs);
      this.error.set(null);
    } catch (error) {
      // Un repaso que falla no borra lo que ya se ve.
      if (request === this.request && !this.loaded()) {
        this.error.set(extractApiErrorMessage(error));
        return;
      }
    }
    if (request === this.request) this.loaded.set(true);
  }
}
