import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, Type, provideZonelessChangeDetection } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { EMPTY } from 'rxjs';
import { initialAuthState } from '../store/auth/auth.reducer';
import { initialConfigState } from '../store/config/config.reducer';
import { initialNotificationsState } from '../store/notifications/notifications.reducer';
import { initialSubscriptionState } from '../store/subscription/subscription.reducer';
import { initialTenantState } from '../store/tenant/tenant.reducer';
import { initialVexiState } from '../store/vexi/vexi.reducer';
import { ButtonComponent } from '../../shared/components/button/button.component';
import { HeaderComponent } from '../../shared/components/header/header.component';
import { ItemListComponent } from '../../shared/components/item-list/item-list.component';
import { OptionsDropdownComponent } from '../../shared/components/options-dropdown/options-dropdown.component';
import { SidebarComponent } from '../../shared/components/sidebar/sidebar.component';
import { StoreDeliveryLayoutComponent } from '../../private/layouts/store-delivery/store-delivery-layout.component';
import { IconComponent } from '../../shared/components/icon/icon.component';
import { InputComponent } from '../../shared/components/input/input.component';
import { InputsearchComponent } from '../../shared/components/inputsearch/inputsearch.component';
import { PaginationComponent } from '../../shared/components/pagination/pagination.component';
import { QuantityControlComponent } from '../../shared/components/quantity-control/quantity-control.component';
import { StatsComponent } from '../../shared/components/stats/stats.component';
import { ChartComponent } from '../../shared/components/chart/chart.component';
import { EmptyStateComponent } from '../../shared/components/empty-state/empty-state.component';
import { ChannelsLogCardComponent } from '../../private/modules/store/dashboard/components/channels-log-card/channels-log-card.component';
import {
  InputButtonOption,
  InputButtonsComponent,
} from '../../shared/components/input-buttons/input-buttons.component';
import { StickyHeaderComponent } from '../../shared/components/sticky-header/sticky-header.component';
import { ToggleComponent } from '../../shared/components/toggle/toggle.component';

@Component({
  imports: [
    ButtonComponent,
    IconComponent,
    InputComponent,
    InputsearchComponent,
    PaginationComponent,
    QuantityControlComponent,
    StatsComponent,
    StickyHeaderComponent,
    ToggleComponent,
  ],
  template: `
    <app-sticky-header
      title="Órdenes"
      [tabs]="[{ id: 'a', label: 'Ventas' }, { id: 'b', label: 'Historial' }]"
      [actions]="[{ id: 'new', label: 'Nueva', variant: 'primary', icon: 'plus' }]"
    />
    <div class="stats-container sticky top-header-tabs">
      <app-stats title="Ventas" value="$ 120.000" smallText="12 hoy" />
    </div>
    <app-button data-t="button">Guardar</app-button>
    <button type="button" data-t="icon" class="h-7 w-7"><app-icon name="plus" [size]="20" /></button>
    <app-input data-t="input" label="Nombre" size="sm" />
    <app-inputsearch data-t="search" size="sm" />
    <app-quantity-control data-t="qty" size="sm" [editable]="true" />
    <app-toggle data-t="toggle" [checked]="true" />
    <app-pagination [currentPage]="2" [totalPages]="5" [total]="50" [limit]="10" />
    <a data-t="link" href="#" class="inline-flex items-center gap-2 min-h-[36px] px-3 py-2 rounded-lg"><app-icon name="clock" [size]="16" /></a>
    <div data-t="role" role="button" tabindex="0" class="inline-flex items-center px-2 py-1 text-xs">Elegir</div>
    <div class="relative w-24 h-24">
      <button type="button" data-t="corner" class="absolute top-1 right-1 p-1.5 rounded-full"><app-icon name="x" [size]="14" /></button>
    </div>
    <p data-t="text" class="text-[10px]">pequeño</p>
    <p data-t="body" class="text-sm">normal</p>
  `,
})
class SampleComponent {}

/** Lo que Rafael pidió dejar como antes: logos, filtros y botones de tarjeta. */
@Component({
  imports: [HeaderComponent, ItemListComponent, OptionsDropdownComponent, SidebarComponent],
  template: `
    <app-header />
    <app-sidebar title="Tienda" [showVlink]="false" />
    <app-options-dropdown [actions]="dropdownActions" [filters]="filters" />
    <app-item-list [data]="items" [cardConfig]="{ titleKey: 'name' }" [actions]="cardActions" />
  `,
})
class FixedSampleComponent {
  readonly dropdownActions = [
    { label: 'Exportar', icon: 'download', action: 'export' },
    { label: 'Importar', icon: 'upload', action: 'import' },
  ];
  readonly filters = [
    { key: 'state', label: 'Estado', type: 'select' as const, options: [{ value: 'a', label: 'A' }] },
  ];
  readonly items = [{ id: 1, name: 'Café' }];
  readonly cardActions = [
    { label: 'Editar', icon: 'edit', action: () => undefined },
    { label: 'Borrar', icon: 'trash-2', action: () => undefined },
  ];
}

/** Controles segmentados y el atajo de crear junto al buscador. */
@Component({
  imports: [ButtonComponent, FormsModule, IconComponent, InputButtonsComponent],
  template: `
    <app-input-buttons
      data-t="channels"
      [options]="channelOptions"
      [ngModel]="'channels'"
      [hideLabelsOnMobile]="true"
      [equalWidth]="false"
      customWrapperClass="!w-auto !mt-0 shrink-0"
      customContainerClass="!h-9 !rounded-lg"
    />
    <app-input-buttons data-t="segmented" [options]="textOptions" [ngModel]="'a'" />
    <app-button
      data-t="create"
      variant="outline"
      size="md"
      customClasses="w-10 sm:w-11 !px-0 bg-surface !rounded-[10px] shrink-0"
    >
      <app-icon slot="icon" name="plus" [size]="18"></app-icon>
    </app-button>
  `,
})
class SegmentedSampleComponent {
  readonly channelOptions: InputButtonOption[] = [
    { value: 'channels', label: 'Rosa', icon: 'pie-chart' },
    { value: 'log', label: 'Bitácora', icon: 'notebook-pen' },
  ];
  readonly textOptions: InputButtonOption[] = [
    { value: 'a', label: 'Día' },
    { value: 'b', label: 'Semana' },
    { value: 'c', label: 'Mes' },
  ];
}

/** Fila de métricas del panel principal, con sus textos de abajo reales. */
@Component({
  imports: [StatsComponent],
  template: `
    <div class="stats-container">
      <app-stats title="Ingresos" value="$0" smallText="Sin IVA: $0" iconName="dollar-sign" />
      <app-stats title="Ganancias" value="$0" smallText="Tras gastos: $0" iconName="trending-up" />
      <app-stats title="Balance" value="$0" smallText="Caja acumulada: $0" iconName="wallet" />
      <app-stats title="Gastos" value="$0" smallText="0.0% vs período anterior" iconName="trending-down" />
    </div>
  `,
})
class StatsRowSampleComponent {}

/**
 * Tarjetas de gráfico del panel principal: el marco de «Tendencia de Ventas»
 * (copiado de dashboard.component.ts) y la tarjeta real de «Ventas por Canal».
 */
@Component({
  imports: [ChannelsLogCardComponent, ChartComponent, EmptyStateComponent, OptionsDropdownComponent],
  template: `
    <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <div data-t="trend" class="dashboard-chart-card lg:col-span-2 bg-surface rounded-xl shadow-[0_2px_8px_rgba(0,0,0,0.07)] md:border md:border-border overflow-hidden flex flex-col">
        <div class="p-4 border-b border-border flex items-center justify-between gap-2">
          <div>
            <h3 class="font-semibold text-text-primary text-sm">Tendencia de Ventas</h3>
            <p class="text-xs text-text-secondary">Últimos 30 días</p>
          </div>
          <app-options-dropdown [filters]="filters" title="Período" triggerLabel="Período" />
        </div>
        <div class="dashboard-chart-body p-4 flex-1">
          @if (state === 'loading') {
            <div class="h-56 flex items-center justify-center">
              <div class="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
          } @else if (state === 'empty') {
            <app-empty-state
              icon="bar-chart-2"
              title="No hay datos de ventas"
              description="Realiza ventas para ver las tendencias"
              [showActionButton]="false"
              size="sm"
            />
          } @else {
            <app-chart size="large"></app-chart>
          }
        </div>
      </div>
      <app-channels-log-card data-t="channels" [loading]="state === 'loading'" [empty]="state === 'empty'" />
    </div>
  `,
})
class DashboardChartsSampleComponent {
  state: 'chart' | 'empty' | 'loading' = 'chart';
  readonly filters = [
    { key: 'preset', label: 'Período', type: 'select' as const, options: [{ value: 'month', label: 'Mes' }] },
  ];
}

/**
 * El paquete de pruebas carga todas las hojas. La de la lista de órdenes de la
 * organización no está en estas pantallas y reescribe `.flex` de toda la página.
 */
const isForeign = (node: HTMLStyleElement | HTMLLinkElement) =>
  Array.from(node.sheet?.cssRules ?? []).some(
    (rule) => rule instanceof CSSStyleRule && rule.selectorText === '.flex.gap-2.items-center',
  );

/**
 * Copia lo pintado a un iframe del ancho pedido para que respondan los
 * `@media` de verdad: mide el panel en celular y en escritorio.
 */
async function renderAt(
  width: number,
  level: string | null,
  sample: Type<unknown> = SampleComponent,
  frameHeight = 844,
  setup?: (instance: unknown) => void,
): Promise<HTMLIFrameElement> {
  const fixture = TestBed.createComponent(sample);
  setup?.(fixture.componentInstance);
  fixture.changeDetectorRef.markForCheck();
  await fixture.whenStable();
  const frame = document.createElement('iframe');
  frame.style.cssText = `width:${width}px!important;max-width:none!important;height:${frameHeight}px;border:0`;
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  const loads: Promise<unknown>[] = [];
  document.querySelectorAll('style, link[rel="stylesheet"]').forEach((node) => {
    if (isForeign(node as HTMLStyleElement)) return;
    const copy = doc.importNode(node, true) as HTMLElement;
    if (copy.tagName === 'LINK') {
      (copy as HTMLLinkElement).href = (node as HTMLLinkElement).href;
      loads.push(new Promise((done) => (copy.onload = copy.onerror = done)));
    }
    doc.head.appendChild(copy);
  });
  // Se mide el estado final: sin transiciones (paginador, perilla) ni animaciones.
  const still = doc.createElement('style');
  still.textContent =
    '*,*::before,*::after{transition:none!important;animation:none!important}';
  doc.head.appendChild(still);
  if (level) doc.documentElement.setAttribute('data-ui-scale', level);
  // El contenido entra cuando ya cargaron todas las hojas: si se pinta antes,
  // un estilo que llega tarde arranca transiciones y se mide a mitad de camino.
  await Promise.all(loads);
  doc.body.innerHTML = fixture.nativeElement.outerHTML;
  doc.body.getBoundingClientRect();
  return frame;
}

describe('Tamaño de la interfaz · medidas reales', () => {
  let frame: HTMLIFrameElement;
  const el = (selector: string) =>
    frame.contentDocument!.querySelector(selector) as HTMLElement;
  const box = (selector: string) => el(selector).getBoundingClientRect();
  const font = (selector: string) =>
    parseFloat(frame.contentWindow!.getComputedStyle(el(selector)).fontSize);
  /** Alto de la zona que responde al toque, contando un `::after` que la amplía. */
  const touchHeight = (selector: string) => {
    const after = frame.contentWindow!.getComputedStyle(el(selector), '::after');
    return Math.max(box(selector).height, parseFloat(after.height) || 0);
  };
  const touchWidth = (selector: string) => {
    const after = frame.contentWindow!.getComputedStyle(el(selector), '::after');
    return Math.max(box(selector).width, parseFloat(after.width) || 0);
  };

  beforeEach(() =>
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({
          initialState: {
            auth: initialAuthState,
            config: initialConfigState,
            notifications: initialNotificationsState,
            subscription: initialSubscriptionState,
            tenant: { ...initialTenantState, domainConfig: null },
            vexi: initialVexiState,
          },
        }),
        provideMockActions(() => EMPTY),
      ],
    }),
  );
  afterEach(() => frame?.remove());

  for (const level of ['small', 'compact', 'medium', 'normal', 'large']) {
    it(`celular, ${level}: las tarjetas de métricas no dejan hueco abajo`, async () => {
      frame = await renderAt(390, level, StatsRowSampleComponent);
      const cards = Array.from(frame.contentDocument!.querySelectorAll('.stat-card')) as HTMLElement[];
      expect(cards.length).toBe(4);
      const heights = cards.map((card) => card.getBoundingClientRect().height);
      const tallest = Math.max(...heights);
      const tops: number[] = [];
      cards.forEach((card, i) => {
        const r = card.getBoundingClientRect();
        const title = card.querySelector('.stat-title')!.getBoundingClientRect();
        const small = card.querySelector('.stat-small')!.getBoundingClientRect();
        const icon = card.querySelector('.stat-icon')!.getBoundingClientRect();
        const top = title.top - r.top;
        const bottom = r.bottom - small.bottom;
        tops.push(top);
        // Fila pareja, al alto de la más alta; el sobrante se reparte igual.
        expect(r.height).withContext(`tarjeta ${i} alto`).toBeCloseTo(tallest, 1);
        expect(Math.abs(top - bottom)).withContext(`tarjeta ${i}: arriba ${top}, abajo ${bottom}`).toBeLessThanOrEqual(0.5);
        // El ícono sigue en la esquina, a la altura del título.
        expect(Math.abs(icon.top - title.top)).withContext(`tarjeta ${i} ícono`).toBeLessThanOrEqual(1);
        expect(r.right - icon.right).withContext(`tarjeta ${i} ícono derecha`).toBeLessThanOrEqual(r.width * 0.12);
      });
      // La más alta queda justa: su relleno es el de la tarjeta, sin aire extra.
      const padding = parseFloat(frame.contentWindow!.getComputedStyle(cards[0]).paddingTop);
      expect(Math.min(...tops)).withContext('relleno de la más alta').toBeLessThanOrEqual(padding + 1.5);
    });
  }

  for (const level of ['small', 'compact', 'medium', 'normal', 'large']) {
    for (const state of ['chart', 'empty', 'loading'] as const) {
      it(`celular 390×844, ${level}, ${state}: cada gráfico del panel mide a lo sumo el 35 % del alto`, async () => {
        frame = await renderAt(390, level, DashboardChartsSampleComponent, 844, (c) => {
          (c as DashboardChartsSampleComponent).state = state;
        });
        for (const card of ['[data-t=trend]', '[data-t=channels] [data-testid=channels-card]']) {
          const r = box(card);
          expect(r.height).withContext(`${card} alto`).toBeLessThanOrEqual(844 * 0.35 + 0.5);
          expect(r.height).withContext(`${card} alto`).toBeGreaterThanOrEqual(239.5);
          const body = el(`${card} > .dashboard-chart-body:not(.hidden)`);
          const b = body.getBoundingClientRect();
          // El cuerpo cabe completo dentro de la tarjeta, bajo el encabezado.
          expect(b.bottom).withContext(`${card} cuerpo`).toBeLessThanOrEqual(r.bottom + 0.5);
          expect(b.top).withContext(`${card} cuerpo`).toBeGreaterThan(r.top + 30);
          if (state === 'chart') {
            const chart = el(`${card} .chart-container`).getBoundingClientRect();
            expect(chart.height).withContext(`${card} gráfico`).toBeGreaterThanOrEqual(120);
            expect(chart.bottom).withContext(`${card} gráfico`).toBeLessThanOrEqual(b.bottom + 0.5);
          } else {
            if (level !== 'large') {
              // Nada se recorta ni hace falta desplazar (en «Grande» se desplaza, abajo).
              expect(body.scrollHeight).withContext(`${card} ${state} recorte`).toBeLessThanOrEqual(body.clientHeight + 1);
            }
            // Si no cupiera, nada queda por encima del inicio del desplazamiento.
            const content = (body.querySelector('.empty-state-icon') ?? body.firstElementChild!).getBoundingClientRect();
            const padTop = parseFloat(frame.contentWindow!.getComputedStyle(body).paddingTop);
            expect(content.top).withContext(`${card} ${state} arriba`).toBeGreaterThanOrEqual(b.top + padTop - 0.5);
          }
        }
      });
    }
  }

  it('celular pequeño 390×667: el gráfico conserva un mínimo legible de 240 px', async () => {
    frame = await renderAt(390, 'compact', DashboardChartsSampleComponent, 667);
    expect(box('[data-t=trend]').height).toBeCloseTo(240, 0);
    expect(el('[data-t=trend] .chart-container').getBoundingClientRect().height).toBeGreaterThanOrEqual(120);
  });

  for (const level of ['medium', 'normal', 'large']) {
    it(`celular pequeño 390×667, ${level}, sin datos: el estado vacío no se recorta arriba y se desplaza`, async () => {
      frame = await renderAt(390, level, DashboardChartsSampleComponent, 667, (c) => {
        (c as DashboardChartsSampleComponent).state = 'empty';
      });
      for (const card of ['[data-t=trend]', '[data-t=channels] [data-testid=channels-card]']) {
        const body = el(`${card} > .dashboard-chart-body:not(.hidden)`);
        const b = body.getBoundingClientRect();
        const padTop = parseFloat(frame.contentWindow!.getComputedStyle(body).paddingTop);
        const icon = body.querySelector('.empty-state-icon')!.getBoundingClientRect();
        const text = body.querySelector('.empty-state-description')!.getBoundingClientRect();
        // El círculo del ícono empieza dentro del cuerpo, no por encima.
        expect(icon.top).withContext(`${card} ícono`).toBeGreaterThanOrEqual(b.top + padTop - 0.5);
        // Lo que no cabe queda abajo, al alcance del desplazamiento.
        body.scrollTop = body.scrollHeight;
        expect(body.querySelector('.empty-state-description')!.getBoundingClientRect().bottom)
          .withContext(`${card} texto alcanzable`)
          .toBeLessThanOrEqual(b.bottom + 0.5);
        body.scrollTop = 0;
        expect(text.height).toBeGreaterThan(0);
      }
    });
  }

  it('escritorio 1280 y tableta 768: los gráficos del panel siguen como antes', async () => {
    const cards = ['[data-t=trend]', '[data-t=channels] [data-testid=channels-card]'];
    const measure = () =>
      cards.map((card) => ({
        card: Math.round(box(card).height * 10) / 10,
        chart: Math.round(el(`${card} .chart-container`).getBoundingClientRect().height * 10) / 10,
      }));
    for (const width of [768, 1280]) {
      for (const level of ['small', 'compact', 'medium', 'normal', 'large']) {
        frame = await renderAt(width, level, DashboardChartsSampleComponent);
        const now = measure();
        // Lo mismo sin las clases nuevas = como estaba antes de este ajuste.
        frame.contentDocument!.querySelectorAll('.dashboard-chart-card, .dashboard-chart-body').forEach((node) =>
          node.classList.remove('dashboard-chart-card', 'dashboard-chart-body'),
        );
        expect(now).withContext(`${width} ${level}`).toEqual(measure());
        // «Más pequeño» lo reduce en proporción (400 px × 0,75 = 300 px).
        expect(now[0].chart).withContext(`${width} ${level} tendencia`).toBeGreaterThanOrEqual(level === 'small' ? 299 : 319);
        frame.remove();
      }
    }
  });

  for (const level of ['small', 'compact', 'medium', 'normal', 'large']) {
    it(`celular, ${level}: se toca en 44 px y se escribe en 16 px`, async () => {
      frame = await renderAt(390, level);
      for (const target of [
        '[data-t=button] button',
        '[data-t=icon]',
        '[data-t=input] input',
        '[data-t=search] .inputsearch-wrapper',
        '[data-t=qty] button',
        '[data-t=toggle] button',
        '.sticky-header-tab',
        'app-sticky-header app-button button',
        '.pagination-page.active',
        '[data-t=link]',
        '[data-t=role]',
        '[data-t=corner]',
      ]) {
        expect(touchHeight(target)).withContext(target).toBeGreaterThanOrEqual(43.9);
      }
      for (const button of ['[data-t=icon]', '[data-t=qty] button', 'app-sticky-header app-button button', '.pagination-page.active', '[data-t=link]']) {
        expect(box(button).width).withContext(button).toBeGreaterThanOrEqual(43.9);
      }
      // El botón superpuesto conserva su forma y amplía solo la zona que se toca.
      expect(box('[data-t=corner]').height).withContext('esquina visible').toBeLessThan(40);
      expect(touchWidth('[data-t=corner]')).withContext('esquina').toBeGreaterThanOrEqual(43.9);
      for (const field of ['[data-t=input] input', '[data-t=search] input', '[data-t=qty] input']) {
        expect(font(field)).withContext(field).toBeGreaterThanOrEqual(16);
      }
      expect(font('[data-t=body]')).toBeGreaterThanOrEqual(12);
      // La perilla encendida llega al borde derecho del riel.
      const rail = box('[data-t=toggle] button');
      const knob = box('[data-t=toggle] button > span');
      expect(rail.right - knob.right).withContext('perilla').toBeLessThanOrEqual(4);
      expect(rail.right - knob.right).withContext('perilla').toBeGreaterThanOrEqual(0);
    });

    it(`celular, ${level}: las métricas quedan justo debajo de la cabecera con pestañas`, async () => {
      frame = await renderAt(390, level);
      const header = box('app-sticky-header > div').height;
      const top = parseFloat(frame.contentWindow!.getComputedStyle(el('.stats-container')).top);
      expect(top - header).withContext(`cabecera ${header}, pegado en ${top}`).toBeGreaterThanOrEqual(-1);
      expect(top - header).withContext(`cabecera ${header}, pegado en ${top}`).toBeLessThanOrEqual(6);
    });
  }

  for (const level of ['small', 'compact', 'medium', 'normal', 'large']) {
    it(`celular, ${level}: la píldora del control segmentado queda dentro de su carril`, async () => {
      frame = await renderAt(390, level, SegmentedSampleComponent);
      for (const control of ['[data-t=channels]', '[data-t=segmented]']) {
        const rail = box(`${control} [role=group]`);
        const buttons = Array.from(
          frame.contentDocument!.querySelectorAll(`${control} [role=group] > button`),
        ) as HTMLElement[];
        expect(buttons.length).withContext(control).toBeGreaterThan(1);
        buttons.forEach((button, i) => {
          const pill = button.getBoundingClientRect();
          const where = `${control} botón ${i}`;
          expect(pill.top).withContext(`${where} arriba`).toBeGreaterThanOrEqual(rail.top - 0.5);
          expect(pill.bottom).withContext(`${where} abajo`).toBeLessThanOrEqual(rail.bottom + 0.5);
          expect(pill.left).withContext(`${where} izquierda`).toBeGreaterThanOrEqual(rail.left - 0.5);
          expect(pill.right).withContext(`${where} derecha`).toBeLessThanOrEqual(rail.right + 0.5);
          // Se sigue tocando en 44 px: ancho real, alto por la zona invisible.
          expect(pill.width).withContext(`${where} ancho`).toBeGreaterThanOrEqual(43.9);
          const after = frame.contentWindow!.getComputedStyle(button, '::after');
          expect(Math.max(pill.height, parseFloat(after.height) || 0))
            .withContext(`${where} alto táctil`).toBeGreaterThanOrEqual(43.9);
        });
      }
    });
  }

  it('escritorio: compacto mide el 80 % y la letra no baja de 11 px', async () => {
    const sizes = () => ({
      button: box('[data-t=button] button').height,
      card: box('app-stats').height,
      icon: box('[data-t=icon] svg').width,
      body: font('[data-t=body]'),
      text: font('[data-t=text]'),
    });
    frame = await renderAt(1280, null);
    const before = sizes();
    frame.remove();
    frame = await renderAt(1280, 'normal');
    expect(sizes()).toEqual(before);
    frame.remove();
    frame = await renderAt(1280, 'compact');
    const compact = sizes();
    expect(compact.button / before.button).toBeCloseTo(0.8, 2);
    expect(compact.icon / before.icon).toBeCloseTo(0.8, 2);
    expect(compact.card / before.card).toBeLessThan(0.87);
    expect(compact.body).toBeCloseTo(11.2, 1);
    expect(compact.text).toBe(10);
    frame.remove();
    frame = await renderAt(1280, 'medium');
    const medium = sizes();
    expect(medium.button / before.button).toBeCloseTo(0.9, 2);
    expect(medium.icon / before.icon).toBeCloseTo(0.9, 2);
  });

  it('escritorio: «Más pequeño» mide el 75 % y la letra se queda en su piso de 11 px', async () => {
    const sizes = () => ({
      button: box('[data-t=button] button').height,
      icon: box('[data-t=icon] svg').width,
      body: font('[data-t=body]'),
      text: font('[data-t=text]'),
    });
    frame = await renderAt(1280, null);
    const before = sizes();
    frame.remove();
    frame = await renderAt(1280, 'small');
    const small = sizes();
    expect(small.button / before.button).toBeCloseTo(0.75, 2);
    expect(small.icon / before.icon).toBeCloseTo(0.75, 2);
    // text-sm (14 px) bajaría a 10,5 px: el piso lo deja en 11.
    expect(small.body).toBe(11);
    // Lo que ya era menor que el piso conserva su tamaño, no se achica más.
    expect(small.text).toBe(10);
  });

  for (const level of ['small', 'compact', 'medium', 'normal', 'large']) {
    it(`celular, ${level}: los botones − / + del menú del usuario se tocan en 44 px y la fila cabe`, async () => {
      frame = await renderAt(390, level, FixedSampleComponent);
      for (const step of ['[data-testid=ui-scale-decrease]', '[data-testid=ui-scale-increase]']) {
        expect(box(step).height).withContext(`${level} ${step} alto`).toBeGreaterThanOrEqual(43.9);
        expect(box(step).width).withContext(`${level} ${step} ancho`).toBeGreaterThanOrEqual(43.9);
      }
      const row = box('[data-testid=user-dropdown-ui-scale]');
      const menu = box('.dropdown-menu');
      expect(row.right).withContext(`${level} fila dentro del menú`).toBeLessThanOrEqual(menu.right + 0.5);
      expect(menu.width).withContext(`${level} menú cabe en 390`).toBeLessThanOrEqual(390);
      const value = el('[data-testid=ui-scale-value]');
      expect(value.scrollWidth).withContext(`${level} nombre del nivel sin recorte`).toBeLessThanOrEqual(value.clientWidth + 1);
      expect(font('[data-testid=ui-scale-value]')).withContext(`${level} letra`).toBeGreaterThanOrEqual(12);
    });
  }
  describe('tamaño fijo (visto bueno de Rafael)', () => {
    const levels = ['small', 'compact', 'medium', 'normal', 'large'];
    const size = (selector: string) => {
      const { width, height } = box(selector);
      return { width: Math.round(width * 10) / 10, height: Math.round(height * 10) / 10 };
    };

    for (const width of [390, 1280]) {
      it(`${width}px: el logo del menú lateral mide lo mismo que sin escala`, async () => {
        frame = await renderAt(width, null, FixedSampleComponent);
        const before = { logo: size('.logo-container'), icon: size('.logo-container svg') };
        expect(before.logo).toEqual({ width: 38.4, height: 38.4 });
        frame.remove();
        for (const level of levels) {
          frame = await renderAt(width, level, FixedSampleComponent);
          expect(size('.logo-container')).withContext(level).toEqual(before.logo);
          expect(size('.logo-container svg')).withContext(level).toEqual(before.icon);
          frame.remove();
        }
      });
    }

    it('repartos: el logo de la tienda y su respaldo quedan fuera de la escala', () => {
      // Misma regla que los logos medidos arriba; aquí se fija que la lleven.
      const consts = JSON.stringify(
        (StoreDeliveryLayoutComponent as unknown as { ɵcmp: { consts: unknown } }).ɵcmp.consts,
      );
      expect(consts.match(/"data-ui-fixed"/g)?.length).toBe(2);
    });

    it('celular: el logo del encabezado mide exactamente lo mismo que el del menú lateral, en todos los niveles', async () => {
      // Con logo: se mide la imagen, como la ve el usuario.
      const withLogo = async () => {
        const doc = frame.contentDocument!;
        for (const container of ['.mobile-logo-container', '.logo-container']) {
          const host = doc.querySelector(container)!;
          const img = doc.createElement('img');
          // Mismo atributo de encapsulación que el componente, para que le apliquen sus estilos.
          for (const attr of Array.from(host.attributes)) {
            if (attr.name.startsWith('_ngcontent')) img.setAttribute(attr.name, '');
          }
          img.className = container === '.logo-container' ? 'w-full h-full object-contain' : 'mobile-logo';
          img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
          host.replaceChildren(img);
          await img.decode();
        }
      };
      for (const level of [null, ...levels]) {
        frame = await renderAt(390, level, FixedSampleComponent);
        const sidebar = size('.logo-container');
        expect(sidebar).withContext(`${level} menú lateral`).toEqual({ width: 38.4, height: 38.4 });
        expect(size('.mobile-logo-container')).withContext(`${level} encabezado`).toEqual(sidebar);
        await withLogo();
        expect(size('.mobile-logo-container img')).withContext(`${level} imagen`).toEqual(size('.logo-container img'));
        expect(size('.mobile-logo-container img')).withContext(`${level} imagen`).toEqual(sidebar);
        // «Justo como este»: imagen completa, sin borde fino y mismo radio.
        const css = (selector: string) => frame.contentWindow!.getComputedStyle(el(selector));
        for (const prop of ['objectFit', 'borderRadius', 'borderTopWidth', 'outlineStyle'] as const) {
          const [header, side] = prop === 'objectFit'
            ? [css('.mobile-logo-container img'), css('.logo-container img')]
            : [css('.mobile-logo-container'), css('.logo-container')];
          expect(header[prop]).withContext(`${level} ${prop}`).toBe(side[prop]);
        }
        expect(css('.mobile-logo-container img').objectFit).withContext(`${level} sin recorte`).toBe('contain');
        expect(css('.mobile-logo-container').outlineStyle).withContext(`${level} sin borde`).toBe('none');
        frame.remove();
      }
    });

    it('celular: los botones de acciones y filtros son cuadrados y se tocan en 44 px', async () => {
      frame = await renderAt(390, null, FixedSampleComponent);
      for (const trigger of ['.actions-trigger', '.filters-trigger']) {
        expect(size(trigger)).withContext(`sin escala ${trigger}`).toEqual({ width: 40, height: 40 });
      }
      frame.remove();
      for (const level of levels) {
        frame = await renderAt(390, level, FixedSampleComponent);
        for (const trigger of ['.actions-trigger', '.filters-trigger']) {
          const { width, height } = size(trigger);
          expect(width).withContext(`${level} ${trigger}`).toBe(height);
          expect(height).withContext(`${level} ${trigger}`).toBeGreaterThanOrEqual(44);
          const icon = box(`${trigger} svg`);
          const button = box(trigger);
          expect(Math.abs(icon.left + icon.width / 2 - (button.left + button.width / 2)))
            .withContext(`${level} ${trigger} ícono centrado`).toBeLessThanOrEqual(0.5);
        }
        frame.remove();
      }
    });

    it('celular: el ícono de acciones, filtros y el atajo de crear vuelve a su tamaño original', async () => {
      for (const level of levels) {
        frame = await renderAt(390, level, FixedSampleComponent);
        for (const trigger of ['.actions-trigger', '.filters-trigger']) {
          expect(size(`${trigger} svg`)).withContext(`${level} ${trigger}`).toEqual({ width: 16, height: 16 });
        }
        frame.remove();
        frame = await renderAt(390, level, SegmentedSampleComponent);
        expect(size('[data-t=create] svg')).withContext(`${level} crear`).toEqual({ width: 18, height: 18 });
        expect(touchHeight('[data-t=create] button')).withContext(`${level} crear`).toBeGreaterThanOrEqual(43.9);
        frame.remove();
      }
    });

    it('escritorio: los disparadores con texto siguen la escala', async () => {
      frame = await renderAt(1280, 'compact', FixedSampleComponent);
      expect(size('.actions-trigger svg').width).toBeCloseTo(12.8, 1);
    });

    for (const width of [390, 1280]) {
      it(`${width}px: los botones de las tarjetas miden lo mismo que antes`, async () => {
        frame = await renderAt(width, null, FixedSampleComponent);
        const before = { button: size('.row-actions-trigger'), icon: size('.row-actions-trigger svg') };
        expect(before.icon).toEqual({ width: 16, height: 16 });
        frame.remove();
        for (const level of levels) {
          frame = await renderAt(width, level, FixedSampleComponent);
          expect(size('.row-actions-trigger')).withContext(level).toEqual(before.button);
          expect(size('.row-actions-trigger svg')).withContext(level).toEqual(before.icon);
          frame.remove();
        }
      });
    }
  });
});
