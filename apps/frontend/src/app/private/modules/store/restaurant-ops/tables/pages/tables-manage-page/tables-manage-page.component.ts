import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, forkJoin, of } from 'rxjs';
import { catchError, concatMap, map } from 'rxjs/operators';
import {
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  InputButtonOption,
  InputButtonsComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  SpinnerComponent,
  StatsComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../../shared/components/index';
import {
  Table,
  TablePosition,
  TableQrResponse,
  TableStatus,
  TransferResult,
} from '../../interfaces';
import { TablesService } from '../../services/tables.service';
import { TableQrPrintService } from '../../services/table-qr-print.service';
import {
  TableFloorMapComponent,
  type TablesRepositionedEvent,
} from '../../components/table-floor-map/table-floor-map.component';
import { TableFormModalComponent } from '../../components/table-form-modal/table-form-modal.component';
import { invadesSpace } from '../../utils/floor-layout.util';
import { TableQrModalComponent } from '../../components/table-qr-modal/table-qr-modal.component';
import { ReorderTablesModalComponent } from '../../components/reorder-tables-modal/reorder-tables-modal.component';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { TransferTableModalComponent } from '../../components/transfer-table-modal/transfer-table-modal.component';

interface TablesStats {
  total: number;
  available: number;
  occupied: number;
  reserved: number;
  cleaning: number;
}

/** Lugar guardado de una mesa; `null` = el plano la ubica sola. */
type SavedPosition = Pick<Table, 'id' | 'pos_x' | 'pos_y'>;

type ViewMode = 'table' | 'floor';

interface TableRow extends Table {
  pos: string;
}

/**
 * Página de gestión de mesas (Restaurant Suite — Fase 1 alignment).
 *
 * Reusa `TablesService` (que ya tenía CRUD sin consumidores) y permite
 * crear / editar / eliminar / reposicionar mesas. Toggle entre vista
 * tabla (lista) y vista plano (drag-to-persist).
 */
@Component({
  selector: 'app-tables-manage-page',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    StickyHeaderComponent,
    StatsComponent,
    CardComponent,
    IconComponent,
    ButtonComponent,
    InputButtonsComponent,
    SpinnerComponent,
    ResponsiveDataViewComponent,
    TableFloorMapComponent,
    TableFormModalComponent,
    TableQrModalComponent,
    ReorderTablesModalComponent,
    TransferTableModalComponent,
  ],
  templateUrl: './tables-manage-page.component.html',
  styleUrl: './tables-manage-page.component.scss',
})
export class TablesManagePageComponent implements OnInit {
  private readonly tablesService = inject(TablesService);
  private readonly qrPrint = inject(TableQrPrintService);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly authFacade = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly tables = signal<Table[]>([]);
  readonly isLoading = signal(false);
  readonly view = signal<ViewMode>('table');

  readonly viewOptions: InputButtonOption[] = [
    { value: 'table', label: 'Tabla', icon: 'list' },
    { value: 'floor', label: 'Plano', icon: 'layout-grid' },
  ];

  readonly isFormOpen = signal(false);
  readonly editingTable = signal<Table | null>(null);
  readonly isFormLoading = signal(false);

  readonly isQrOpen = signal(false);
  readonly qrTable = signal<Table | null>(null);
  readonly isPrintingAllQr = signal(false);

  /**
   * Id de la mesa que se está liberando ahora mismo (QUI-535 · paso 7).
   * Deshabilita su acción "Liberar" mientras las dos llamadas HTTP vuelan,
   * para que un doble clic no dispare dos secuencias cierre+PATCH.
   */
  readonly releasingTableId = signal<number | null>(null);

  /**
   * "Cambiar de mesa" (PLAN-cambio-mesa-swap · paso 5). Misma idea que
   * `releasingTableId`: señal propia anti-doble-clic que cubre desde el
   * clic en la acción hasta que el modal se cierra (confirmado o
   * cancelado), para que un doble clic no abra dos selectores de
   * destino. El guard del POST vive además en el modal (`isConfirming`).
   */
  readonly transferringTableId = signal<number | null>(null);
  readonly isTransferOpen = signal(false);
  readonly transferSource = signal<Table | null>(null);

  /** QUI-1386 — «Reordenar mesas». */
  readonly isReorderOpen = signal(false);
  readonly canReorder = computed(() =>
    this.authFacade.userPermissions().includes('store:tables:update'),
  );

  readonly floorMapKey = signal(0);

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'refresh',
      label: 'Refrescar',
      variant: 'ghost',
      icon: 'refresh-cw',
    },
    {
      id: 'reorder',
      label: 'Reordenar mesas',
      variant: 'outline',
      icon: 'arrow-up-down',
      visible: this.canReorder(),
      disabled: this.tables().length < 2,
    },
    {
      id: 'print-qr',
      label: 'Imprimir QR',
      variant: 'outline',
      icon: 'printer',
      loading: this.isPrintingAllQr(),
      disabled: this.tables().length === 0,
    },
  ]);

  readonly stats = computed<TablesStats>(() => {
    const list = this.tables();
    return {
      total: list.length,
      available: list.filter((t) => t.status === 'available').length,
      occupied: list.filter((t) => t.status === 'occupied').length,
      reserved: list.filter((t) => t.status === 'reserved').length,
      cleaning: list.filter((t) => t.status === 'cleaning').length,
    };
  });

  readonly columns = computed<TableColumn[]>(() => [
    { key: 'name', label: 'Nombre', sortable: true },
    { key: 'zone', label: 'Zona', sortable: true },
    {
      key: 'capacity',
      label: 'Capacidad',
      sortable: true,
      align: 'right',
    },
    { key: 'status', label: 'Estado', sortable: true },
    { key: 'pos', label: 'Plano', align: 'center' },
  ]);

  readonly actions = computed<TableAction[]>(() => [
    {
      label: 'Editar',
      icon: 'edit-2',
      variant: 'primary',
      opensDetail: true,
      action: (item: Table) => this.openEdit(item),
    },
    {
      label: 'QR',
      icon: 'barcode',
      variant: 'secondary',
      tooltip: 'Ver e imprimir el QR de la mesa',
      action: (item: Table) => this.openQr(item),
    },
    {
      label: 'Cambiar de mesa',
      icon: 'arrow-right-left',
      variant: 'secondary',
      tooltip:
        'Mover la cuenta abierta a otra mesa (intercambia cuentas si el destino está ocupado)',
      // Solo con cuenta abierta: `active_session` del floor-map, o
      // `effective_status === 'occupied'` cuando la fila persiste otro
      // estado pero arrastra sesión (mismo criterio que "Liberar").
      show: (item: Table) => this.hasOpenAccount(item),
      disabled: (item: Table) => this.transferringTableId() === item.id,
      action: (item: Table) => this.openTransfer(item),
    },
    {
      label: 'Liberar',
      icon: 'door-open',
      variant: 'warning',
      tooltip: (item: Table) =>
        item.active_session
          ? 'Cerrar la cuenta abierta y devolver la mesa a Disponible'
          : 'Devolver la mesa a Disponible',
      // Solo tiene sentido en una mesa que NO está libre. `effective_status`
      // llega del floor-map (ver `load`), así que también aparece cuando la
      // fila persiste `available` pero arrastra una sesión abierta.
      show: (item: Table) => this.effectiveStatus(item) !== 'available',
      disabled: (item: Table) => this.releasingTableId() === item.id,
      action: (item: Table) => this.confirmRelease(item),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      action: (item: Table) => this.confirmDelete(item),
    },
  ]);

  readonly cardConfig = computed<ItemListCardConfig>(() => ({
    titleKey: 'name',
    subtitleKey: 'zone',
    descriptionKey: 'status',
    badgeField: 'status',
    icon: 'table',
  }));

  readonly rows = computed<TableRow[]>(() =>
    this.tables().map((t) => ({
      ...t,
      pos:
        t.pos_x != null && t.pos_y != null
          ? `(${t.pos_x}, ${t.pos_y})`
          : '—',
    })),
  );

  ngOnInit(): void {
    this.listenPositionSaves();
    this.load();
  }

  load(): void {
    this.isLoading.set(true);
    // La lista paginada (`GET /store/tables`) devuelve la fila cruda: no
    // trae `active_session` ni `effective_status`. El floor-map sí
    // (`tables.service.ts:FloorMapTable`), y es el mismo permiso de lectura,
    // así que se cruzan por id para que la acción "Liberar mesa" sepa si la
    // mesa arrastra una cuenta abierta. Si el floor-map falla, la página
    // sigue cargando con la lista cruda (la acción se apoya entonces en
    // `status`).
    forkJoin({
      page: this.tablesService.listPaginated({ page: 1, limit: 200 }),
      floor: this.tablesService
        .getFloorMap()
        .pipe(catchError(() => of([] as Table[]))),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ page, floor }) => {
          const live = new Map(
            (Array.isArray(floor) ? floor : []).map((t) => [t.id, t]),
          );
          // La página trae hasta 200 mesas; el floor-map, todas y en el mismo orden.
          const listed = page.data ?? [];
          const rows = floor.length > listed.length ? floor : listed;
          this.tables.set(
            rows.map((t) => {
              const l = live.get(t.id);
              return l
                ? {
                    ...t,
                    active_session: l.active_session ?? null,
                    effective_status: l.effective_status ?? t.status,
                    pending_bookings: l.pending_bookings,
                  }
                : t;
            }),
          );
          this.savedPositions.clear();
          for (const { id, pos_x, pos_y } of this.tables()) {
            this.savedPositions.set(id, { id, pos_x, pos_y });
          }
          // Lo que se soltó y sigue guardándose se queda donde se dejó.
          for (const move of this.unsavedMoves) this.applyPositions(move.positions);
          this.isLoading.set(false);
          this.floorMapKey.update((k) => k + 1);
        },
        error: (err: unknown) => {
          this.isLoading.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al cargar las mesas',
          );
        },
      });
  }

  onHeaderAction(id: string): void {
    if (id === 'refresh') this.load();
    if (id === 'reorder') this.isReorderOpen.set(true);
    if (id === 'print-qr') this.printAllQr();
  }

  setView(v: string): void {
    if (v !== 'table' && v !== 'floor') return;
    this.view.set(v);
    if (v === 'floor') this.floorMapKey.update((k) => k + 1);
  }

  openCreate(): void {
    this.editingTable.set(null);
    this.isFormOpen.set(true);
  }

  openEdit(t: Table): void {
    this.editingTable.set(t);
    this.isFormOpen.set(true);
  }

  closeForm(): void {
    this.isFormOpen.set(false);
    this.editingTable.set(null);
  }

  openQr(t: Table): void {
    this.qrTable.set(t);
    this.isQrOpen.set(true);
  }

  closeQr(): void {
    this.isQrOpen.set(false);
    this.qrTable.set(null);
  }

  /**
   * La acción "Cambiar de mesa" solo existe con cuenta abierta
   * (PLAN-cambio-mesa-swap · objetivo 1): `active_session` del floor-map
   * o `effective_status === 'occupied'` cuando la fila persiste otro
   * estado pero arrastra sesión.
   */
  hasOpenAccount(t: Table): boolean {
    return t.active_session != null || this.effectiveStatus(t) === 'occupied';
  }

  /**
   * Abre el selector de mesa destino (paso 5). Pide confirmación con el
   * mismo `dialogService.confirm` que "Liberar" antes de mostrar el modal.
   *
   * `transferringTableId` se arma DENTRO del `.then`, igual que hace
   * `confirmRelease`: la promesa de `DialogService.confirm` solo se
   * asienta desde los botones Confirmar/Cancelar del modal, así que
   * descartar el diálogo con la X o con Escape la deja pendiente para
   * siempre. Armando la bandera antes, ese descarte la dejaba fijada y la
   * guarda de reentrada convertía "Cambiar de mesa" en un no-op silencioso
   * hasta recargar la página.
   */
  private openTransfer(t: Table): void {
    if (this.transferringTableId() != null) return;
    const sessionId = t.active_session?.id;
    this.dialogService
      .confirm({
        title: 'Cambiar de mesa',
        message:
          sessionId != null
            ? `La cuenta abierta de "${t.name}" (sesión #${sessionId}) se moverá a la mesa que elijas. Si la mesa destino está ocupada, ambas cuentas se intercambian.`
            : `La cuenta abierta de "${t.name}" se moverá a la mesa que elijas. Si la mesa destino está ocupada, ambas cuentas se intercambian.`,
        confirmText: 'Elegir destino',
        cancelText: 'Cancelar',
        confirmVariant: 'primary',
      })
      .then((ok: boolean) => {
        if (!ok) return;
        this.transferringTableId.set(t.id);
        this.transferSource.set(t);
        this.isTransferOpen.set(true);
      });
  }

  closeTransfer(): void {
    this.isTransferOpen.set(false);
    this.transferSource.set(null);
    this.transferringTableId.set(null);
  }

  onTransferConfirmed(result: TransferResult): void {
    this.toastService.success(
      result.mode === 'swap'
        ? 'Cuentas intercambiadas entre mesas'
        : 'Cuenta trasladada a la mesa de destino',
    );
    this.closeTransfer();
    this.load();
  }

  /**
   * Imprime los QR de TODAS las mesas visibles en un solo documento: una
   * hoja A4 de marca por mesa. Itera `getQr` por cada mesa con `forkJoin` y
   * delega la composición y la impresión en `TableQrPrintService`.
   */
  printAllQr(): void {
    const list = this.tables();
    if (list.length === 0) return;

    this.isPrintingAllQr.set(true);
    forkJoin(
      list.map((t) =>
        this.tablesService.getQr(t.id).pipe(takeUntilDestroyed(this.destroyRef)),
      ),
    )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (results: TableQrResponse[]) => {
          this.isPrintingAllQr.set(false);
          this.printQrSheets(list, results);
        },
        error: (err: unknown) => {
          this.isPrintingAllQr.set(false);
          this.toastService.error(
            typeof err === 'string'
              ? err
              : 'Error al obtener los QR de las mesas',
          );
        },
      });
  }

  /**
   * Delega en el emisor único. `printMany` es `async`: la promesa se captura
   * aquí para que un fallo del diálogo de impresión no quede flotando sin
   * manejar y el operador vea el error.
   */
  private printQrSheets(tables: Table[], results: TableQrResponse[]): void {
    this.qrPrint.printMany(tables, results).catch(() => {
      this.toastService.error('No se pudieron imprimir los QR de las mesas');
    });
  }

  /**
   * @deprecated Emisor viejo: grilla gris de dos columnas, sin marca y con
   * `print()` disparado antes de que las imágenes cargaran. El emisor único es
   * `TableQrPrintService`. Sin llamadores; se conserva por la regla del repo
   * de no borrar código.
   */
  private printQrSheetsLegacy(
    tables: Table[],
    results: TableQrResponse[],
  ): void {
    const cards = tables
      .map((t, i) => {
        const r = results[i];
        if (!r) return '';
        const zone = t.zone
          ? `<p style="margin:0 0 8px 0;font-size:13px;color:#555;">Zona: ${this.escapeHtml(t.zone)}</p>`
          : '';
        return `
          <div style="break-inside:avoid;page-break-inside:avoid;text-align:center;border:1px solid #e5e7eb;border-radius:10px;padding:16px;background:#fff;">
            <h3 style="margin:0 0 4px 0;font-size:18px;">${this.escapeHtml(t.name)}</h3>
            ${zone}
            <img src="${r.qr_data_url}" style="width:220px;height:220px;margin:8px auto;" />
            <p style="margin:8px 0 0 0;font-size:10px;color:#666;word-break:break-all;">${this.escapeHtml(r.public_url)}</p>
          </div>
        `;
      })
      .join('');

    const html = `
      <div style="font-family:Arial,sans-serif;">
        <h2 style="text-align:center;margin:0 0 16px 0;">QR de las mesas</h2>
        <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:16px;">
          ${cards}
        </div>
      </div>
    `;

    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = 'none';
    iframe.style.opacity = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    if (doc) {
      doc.open();
      doc.write(`
        <html>
          <head>
            <title>QR Mesas</title>
            <style>
              body { margin:0; padding:24px; background:#fff; }
              @media print { body { padding:0; } }
            </style>
          </head>
          <body>${html}</body>
        </html>
      `);
      doc.close();
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    }
    setTimeout(() => iframe.remove(), 1000);
  }

  /**
   * @deprecated Sólo lo consume `printQrSheetsLegacy`. El escape del emisor
   * vivo lo hace `TableQrPrintService`. Se conserva por la regla del repo de
   * no borrar código.
   */
  private escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Estado real de la mesa: el `effective_status` del floor-map cuando lo
   * tenemos, y si no la columna persistida.
   */
  effectiveStatus(t: Table): TableStatus {
    return t.effective_status ?? t.status;
  }

  /**
   * "Liberar mesa" (QUI-535 · paso 7).
   *
   * Decisión de negocio: el desfase entre `tables.status` y las sesiones
   * reales se resuelve con una acción EXPLÍCITA del operador — el backend no
   * auto-reconcilia nada en silencio. Por eso pide confirmación antes de
   * actuar y por eso el mensaje dice exactamente qué se va a cerrar.
   *
   * Nunca se libera una mesa dejando su cuenta abierta: si hay
   * `active_session`, `TablesService.releaseTable` cierra la sesión primero
   * y solo después manda la mesa a `available`.
   */
  private confirmRelease(t: Table): void {
    const sessionId = t.active_session?.id ?? null;
    const statusText = this.statusLabel(this.effectiveStatus(t));
    const message =
      sessionId != null
        ? `La mesa "${t.name}" tiene una cuenta abierta (sesión #${sessionId}). ` +
          'Al liberarla se cerrará esa cuenta y la mesa volverá a Disponible. ' +
          'El pedido no se elimina: queda registrado para cobrarlo o anularlo desde Pedidos.'
        : `La mesa "${t.name}" está en "${statusText}" sin cuenta abierta. Se devolverá a Disponible.`;

    this.dialogService
      .confirm({
        title: 'Liberar mesa',
        message,
        confirmText: 'Liberar mesa',
        cancelText: 'Cancelar',
        confirmVariant: sessionId != null ? 'danger' : 'primary',
      })
      .then((ok: boolean) => {
        if (!ok) return;
        this.releasingTableId.set(t.id);
        this.tablesService
          .releaseTable(t.id, sessionId)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.releasingTableId.set(null);
              this.toastService.success(
                // `t.name` ya suele venir con el prefijo ("Mesa 3"), así que
                // no se le añade otro: "Mesa Mesa 3 liberada" era el bug.
                sessionId != null
                  ? `${t.name} liberada — cuenta cerrada`
                  : `${t.name} liberada`,
              );
              this.load();
            },
            error: (err: unknown) => {
              this.releasingTableId.set(null);
              this.toastService.error(
                typeof err === 'string'
                  ? err
                  : 'No se pudo liberar la mesa. Revisa si tiene una cuenta abierta.',
              );
            },
          });
      });
  }

  private confirmDelete(t: Table): void {
    this.dialogService
      .confirm({
        title: 'Eliminar mesa',
        message: `¿Eliminar la mesa "${t.name}"? Esta acción no se puede deshacer. Las sesiones activas impedirán la eliminación.`,
        confirmText: 'Eliminar',
        confirmVariant: 'danger',
      })
      .then((ok: boolean) => {
        if (!ok) return;
        this.tablesService
          .remove(t.id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.toastService.success('Mesa eliminada');
              this.load();
            },
            error: (err: unknown) => {
              this.toastService.error(
                typeof err === 'string'
                  ? err
                  : 'No se pudo eliminar la mesa. Verifica que no tenga sesiones activas.',
              );
            },
          });
      });
  }

  onFormSaved(): void {
    this.load();
  }

  /** Guardados del plano, uno tras otro y en el orden en que se hicieron. */
  private readonly positionSaves = new Subject<TablesRepositionedEvent>();
  /** Guardados sin respuesta; los que se descartan no se envían. */
  private readonly unsavedMoves = new Set<TablesRepositionedEvent>();
  /** Último lugar confirmado por el servidor de cada mesa. */
  private readonly savedPositions = new Map<number, SavedPosition>();

  /**
   * QUI-1387 — las mesas quedan de una vez donde se ven y se guardan juntas. Si
   * el guardado falla, vuelven a su lugar anterior.
   */
  onTablesRepositioned(event: TablesRepositionedEvent): void {
    if (event.positions.length === 0) return;
    this.applyPositions(event.positions);
    this.unsavedMoves.add(event);
    this.positionSaves.next(event);
  }

  private listenPositionSaves(): void {
    // Sin `takeUntilDestroyed`: salir de la página no cancela lo ya soltado.
    this.destroyRef.onDestroy(() => this.positionSaves.complete());
    this.positionSaves
      .pipe(
        concatMap((event) =>
          this.unsavedMoves.has(event)
            ? this.tablesService.updatePositions(event.positions).pipe(
                map(() => ({ event, saved: true, reason: null as unknown })),
                catchError((reason: unknown) =>
                  of({ event, saved: false, reason }),
                ),
              )
            : EMPTY,
        ),
      )
      .subscribe(({ event, saved, reason }) => {
        this.unsavedMoves.delete(event);
        if (!saved) {
          this.restorePositions(event.positions);
          this.toastService.error(
            typeof reason === 'string' && reason
              ? reason
              : 'No se pudo guardar. Refresca el plano e inténtalo de nuevo.',
          );
          return;
        }
        for (const p of event.positions) this.savedPositions.set(p.id, p);
        if (event.source === 'align') {
          this.toastService.success('Mesas alineadas');
        }
      });
  }

  private applyPositions(positions: SavedPosition[]): void {
    const byId = new Map(positions.map((p) => [p.id, p]));
    this.tables.update((list) =>
      list.map((t) => {
        const p = byId.get(t.id);
        return p ? { ...t, pos_x: p.pos_x, pos_y: p.pos_y } : t;
      }),
    );
  }

  /**
   * Devuelve a su lugar guardado las mesas que nadie movió después. Si otra se
   * soltó mientras tanto en ese lugar, también vuelve al suyo: nunca quedan
   * encimadas.
   */
  private restorePositions(failed: TablePosition[]): void {
    const current = new Map(this.tables().map((t) => [t.id, t]));
    const restored = failed.flatMap((tried) => {
      const now = current.get(tried.id);
      const saved = this.savedPositions.get(tried.id);
      return saved && now?.pos_x === tried.pos_x && now.pos_y === tried.pos_y
        ? [saved]
        : [];
    });
    const later = [...this.unsavedMoves].flatMap((move) => move.positions);
    const taken = restored.some((back) =>
      later.some((moved) => {
        const now = current.get(moved.id);
        return (
          moved.id !== back.id &&
          now?.pos_x === moved.pos_x &&
          now.pos_y === moved.pos_y &&
          back.pos_x != null &&
          back.pos_y != null &&
          invadesSpace(
            { x: back.pos_x, y: back.pos_y },
            { x: moved.pos_x, y: moved.pos_y },
          )
        );
      }),
    );
    if (taken) {
      this.unsavedMoves.clear();
      this.applyPositions([...this.savedPositions.values()]);
      return;
    }
    this.applyPositions(restored);
  }

  statusLabel(s: TableStatus): string {
    return TablesService.statusLabel(s);
  }

  trackById(_i: number, t: Table): number {
    return t.id;
  }
}
