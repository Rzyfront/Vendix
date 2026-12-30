import { Injectable, Injector, computed, inject } from '@angular/core';
import { firstValueFrom, retry, timeout } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import type {
  HybridPrintTrigger,
  KitchenMode,
} from '../../../../../../core/models/store-settings.interface';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  DocumentPrintService,
  type PrintTrigger,
} from '../../../../../../shared/services/print/document-print.service';
import { PrintUnansweredError } from '../../../../../../shared/services/vendix-print/direct-print.service';
import { KitchenPrintLiveService } from '../../../../../../shared/services/kitchen-print/kitchen-print-live.service';
import { KitchenTicketsService } from './kitchen-tickets.service';

/**
 * QUI-1333 — `document_id` de la comanda de corrección que arma el backend
 * (`kitchenCorrectionDocumentId`): `"<ticketId>:correction:<ktiId>:<n>:<antes>"`
 * (`<antes>` opcional en ids viejos; `<ktiId>` negativo: solo va en papel, QUI-1507).
 */
const KITCHEN_CORRECTION_DOCUMENT_RE = /^(\d+):correction:-?\d+:\d+(?::\d+)?$/;
/** QUI-1512 — cambió una nota o «Para llevar»: `"<ticketId>:correction:details:<eventId>"`. */
const KITCHEN_DETAIL_CORRECTION_DOCUMENT_RE = /^(\d+):correction:details:\d+(?::\d+)?$/;

/** Aviso cuando la hoja de corrección no sale: cocina seguiría con el papel viejo. */
export const KITCHEN_CORRECTION_PRINT_FAILED =
  'No se pudo imprimir la corrección para cocina. Avísale a cocina las unidades canceladas o reimprime con «Imprimir comanda».';

/** Nadie contestó: la hoja pudo salir. Repetirla sin mirar deja dos en cocina. */
export const KITCHEN_PRINT_UNANSWERED =
  'No sabemos si la impresora recibió la comanda. Mira la impresora antes de volver a imprimirla.';
export const KITCHEN_CORRECTION_UNANSWERED =
  'No sabemos si la corrección para cocina salió. Mira la impresora; si no está, avísale a cocina las unidades canceladas.';

export const KITCHEN_DETAIL_CORRECTION_PRINT_FAILED =
  'No se pudo imprimir la corrección para cocina. Avísale a cocina el cambio o reimprime con «Imprimir comanda».';
export const KITCHEN_DETAIL_CORRECTION_UNANSWERED =
  'No sabemos si la corrección para cocina salió. Mira la impresora; si no está, avísale a cocina el cambio.';

/** Aviso de una comanda que no salió o de la que no hubo respuesta. */
export const kitchenPrintFailureText = (
  error: unknown,
  failed: string,
  unanswered = KITCHEN_PRINT_UNANSWERED,
): string =>
  error instanceof PrintUnansweredError ? unanswered : failed;

type PrintFailureHandler = (ticketId: number, error?: unknown) => void;

/**
 * QUI-1333 r4 — la comanda salió a mano en híbrida, pero tras los reintentos
 * no quedó registrada como impresa: una cancelación parcial posterior no
 * mandaría hoja de corrección. Mismo tono que los avisos de impresora del KDS
 * híbrido (`toast.warning`); no bloquea nada.
 */
export const kitchenManualPrintMarkFailed = (ticketId: number): string =>
  `La comanda #${ticketId} salió, pero no quedó registrada como impresa. Si cancelas unidades de ese pedido, avísale a cocina: la hoja de corrección no saldrá sola.`;

interface EnqueueOptions {
  onFailure?: PrintFailureHandler;
  /** Se llama solo si la hoja salió (el gateway renderizó un documento). */
  onPrinted?: (ticketId: number) => void;
  documentId?: number | string;
  /** Vendix Print: sin «Enviado a la impresora»; la persona no pidió imprimir. */
  quiet?: boolean;
}

/** Mismo criterio que el backend: solo el valor exacto; lo demás es virtual. */
export function normalizeKitchenMode(raw: unknown): KitchenMode {
  return raw === 'physical' || raw === 'hybrid' ? raw : 'virtual';
}

export function normalizeHybridPrintTrigger(raw: unknown): HybridPrintTrigger {
  return raw === 'on_fire' || raw === 'on_preparation' ? raw : 'manual';
}

/**
 * Imprime la comanda (`kitchen_ticket`) en papel. La impresión es del NAVEGADOR:
 * el backend renderiza el formato (Print Gateway) y este equipo lo imprime. Si la
 * tienda le puso impresora en Vendix Print, sale directo en la de cada área
 * (`DocumentPrintService` lo decide; aquí no cambia nada).
 *
 * - Cocina física (`kitchen_mode === 'physical'`): `printAfterFire` imprime UNA
 *   hoja por orden tras enviar a cocina (igual que siempre).
 * - Cocina híbrida (QUI-1301): el KDS funciona como en virtual y además se
 *   imprime la comanda de cada estación que imprime. Lo automático lo decide el
 *   backend (reclamo atómico, una vez por ticket): `printAfterFire` con el
 *   disparador «Al enviar a cocina» y `printOnPreparation` con «Al pasar a
 *   preparación». Imprime el equipo que hizo la acción, no cada pantalla.
 * - Cocina virtual: `printAfterFire` es un no-op (cero requests) y no hay botón.
 *
 * Cola FIFO de una impresion a la vez y dedupe de 30 s por ticket id para la
 * impresion automatica (mismo patron que `DispatchTicketPrintService`).
 * Una falla de impresion nunca se relanza: el envio a cocina ya ocurrio.
 */
@Injectable({ providedIn: 'root' })
export class KitchenTicketPrintService {
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly toast = inject(ToastService);
  private readonly ticketsApi = inject(KitchenTicketsService);
  private readonly injector = inject(Injector);

  private static readonly AUTO_DEDUP_WINDOW_MS = 30_000;
  /** QUI-1333 r4 — reintentos de la marca `manual_printed_at` (híbrida). */
  static readonly MANUAL_MARK_RETRIES = 2;
  static readonly MANUAL_MARK_RETRY_DELAY_MS = 1_500;
  /**
   * QUI-1358 — tope de cada petición de impresión. Se corta la petición y no
   * solo la espera del botón: una hoja colgada retendría la cola y saldría
   * repetida junto con el reintento.
   */
  static readonly PRINT_REQUEST_TIMEOUT_MS = 30_000;
  /** QUI-1484 — tope de la pregunta «¿la imprimo yo?». */
  static readonly CLAIM_TIMEOUT_MS = 10_000;
  private readonly recentAutoPrints = new Map<number, number>();
  private printChain: Promise<void> = Promise.resolve();

  readonly kitchenMode = computed(() =>
    normalizeKitchenMode(this.settingsFacade.settings()?.restaurant?.kitchen_mode),
  );

  /** Cocina SIN tablero (comandas en papel, entrega a mano). Híbrida no lo es. */
  readonly isPhysicalKitchen = computed(() => this.kitchenMode() === 'physical');

  /** QUI-1301 — tablero KDS + comandas impresas. */
  readonly isHybridKitchen = computed(() => this.kitchenMode() === 'hybrid');

  /** QUI-1301 — «Imprimir comanda» disponible (física o híbrida). */
  readonly canPrintTickets = computed(
    () => this.isPhysicalKitchen() || this.isHybridKitchen(),
  );

  /** QUI-1518 — la comanda (física o híbrida) también lista productos que no se preparan. */
  readonly listsUnprepared = computed(
    () =>
      this.canPrintTickets() &&
      ['selected', 'all'].includes(
        this.settingsFacade.settings()?.restaurant?.paper_delivery_mode ?? 'off',
      ),
  );

  /**
   * QUI-1507 — cocina física con esos productos en la comanda: cada envío imprime
   * solo lo nuevo. Con «No», la hoja de la orden completa de siempre.
   */
  readonly printsOnlyNew = computed(() => this.isPhysicalKitchen() && this.listsUnprepared());

  /** QUI-1301 — disparador de la impresión automática en híbrida. */
  readonly hybridPrintTrigger = computed(() =>
    normalizeHybridPrintTrigger(
      this.settingsFacade.settings()?.restaurant?.hybrid_printing?.print_trigger,
    ),
  );

  /**
   * QUI-1484 — «Enviar a cocina al pedir»: la comanda sale donde está la
   * impresora. Este equipo solo imprime lo que el servidor no se quedó.
   */
  readonly autoFire = computed(
    () => this.settingsFacade.settings()?.restaurant?.kitchen_auto_fire?.enabled === true,
  );

  /**
   * Le dice a quien pidió si la comanda ya salió. Apagada la opción, nada.
   * `ticketIds`: solo la de ese envío, no una ronda anterior sin resolver.
   */
  followOrder(orderId: number | null | undefined, ticketIds: number[] = []): void {
    if (orderId && this.autoFire() && this.canPrintTickets()) {
      void this.injector.get(KitchenPrintLiveService).follow(orderId, ticketIds);
    }
  }

  /**
   * Impresion automatica tras el envio a cocina. Fisica: como siempre. Hibrida
   * con «Al enviar a cocina»: imprime solo lo que el backend le asigna a este
   * equipo. En el resto de casos es un no-op. `orderId`: además le dice a quien
   * pidió si la comanda que imprime el servidor ya salió (QUI-1484).
   */
  printAfterFire(
    ticketIds: Array<number | null | undefined> | null | undefined,
    onFailure?: PrintFailureHandler,
    orderId?: number | null,
  ): void {
    if (!ticketIds?.length) return;
    const valid = [...new Set(ticketIds.filter((id): id is number => id != null))];
    this.followOrder(orderId, valid);
    if (this.isPhysicalKitchen()) {
      // QUI-1484: pregunta siempre. Un equipo con ajustes viejos no sabe que el
      // servidor ya se quedó la comanda, y saldría dos veces.
      if (this.autoFire()) void this.claimAndPrint(valid, onFailure);
      else if (valid.length > 0 && !this.isDuplicateAutoPrint(valid[0])) {
        void this.claimAndPrint(valid, onFailure, true);
      }
      return;
    }
    if (this.isHybridKitchen() && this.hybridPrintTrigger() === 'on_fire') {
      // Fallos agrupados en un solo aviso: el pedido ya está en el KDS.
      let warned = false;
      const warn: PrintFailureHandler =
        onFailure ??
        ((_ticketId, error) => {
          if (warned) return;
          warned = true;
          this.toast.warning(
            kitchenPrintFailureText(
              error,
              'Se envió a cocina, pero no se pudo imprimir la comanda. Imprímela con «Imprimir comanda».',
            ),
          );
        });
      void this.claimAndPrint(this.collapseForMode(ticketIds), warn);
    }
  }

  /**
   * QUI-1301 — el KDS que inició el ticket recibió `print_comanda`: imprime.
   * Si la impresora falla, el ticket ya está en preparación; solo se avisa.
   */
  printOnPreparation(ticketId: number): void {
    this.enqueue(ticketId, 'automatic', {
      onFailure: (_ticketId, error) =>
        this.toast.warning(
          kitchenPrintFailureText(
            error,
            `El ticket #${ticketId} pasó a preparación, pero no se pudo imprimir la comanda. Reimprímela desde el detalle del ticket.`,
          ),
        ),
    });
  }

  /**
   * QUI-1333 — comanda de corrección tras cancelar solo parte de las unidades
   * de un plato. El backend devuelve solo las comandas que ya salieron en papel
   * (física, o híbrida ya impresa), con el `document_id` listo
   * (`"<ticketId>:correction:<ktiId>:<n>"`): la hoja lleva SOLO el plato de
   * esta cancelación con «CORRECCIÓN: −n (antes ×Q, quedan ×K)» y una cabecera
   * de corrección. Sin dedupe contra la comanda original: es otra hoja, no un
   * reintento. Cocina virtual nunca imprime.
   *
   * Disparador `'explicit'`: la corrección no depende de que el formato tenga
   * activa la autoimpresión (cocina ya tiene el papel viejo). Si aun así no
   * sale ninguna hoja, el cajero ve el aviso.
   */
  printCorrection(documentIds: ReadonlyArray<string | null | undefined> | null | undefined): void {
    if (!documentIds?.length || !this.canPrintTickets()) return;
    for (const documentId of new Set(documentIds)) {
      if (!documentId) continue;
      const detail = KITCHEN_DETAIL_CORRECTION_DOCUMENT_RE.exec(documentId);
      const match = detail ?? KITCHEN_CORRECTION_DOCUMENT_RE.exec(documentId);
      if (!match) continue;
      this.enqueue(Number(match[1]), 'explicit', {
        onFailure: (_ticketId, error) =>
          this.toast.warning(
            detail
              ? kitchenPrintFailureText(
                  error,
                  KITCHEN_DETAIL_CORRECTION_PRINT_FAILED,
                  KITCHEN_DETAIL_CORRECTION_UNANSWERED,
                )
              : kitchenPrintFailureText(error, KITCHEN_CORRECTION_PRINT_FAILED, KITCHEN_CORRECTION_UNANSWERED),
          ),
        documentId,
        quiet: true,
      });
    }
  }

  /**
   * Impresion manual (boton "Imprimir comanda"): siempre imprime. En híbrida,
   * QUI-1333: cada comanda que sale deja la marca `manual_printed_at`, así una
   * cancelación parcial posterior manda su hoja de corrección.
   *
   * La promesa se resuelve (nunca rechaza) cuando terminan todas las hojas, con
   * o sin éxito: sirve para bloquear el botón mientras imprime (QUI-1358).
   */
  async printTickets(ticketIds: number[]): Promise<void> {
    if (!ticketIds?.length) return;
    const onPrinted = this.isHybridKitchen()
      ? (id: number) => this.markManualPrint(id)
      : undefined;
    await Promise.all(
      this.collapseForMode(ticketIds).map((id) => this.enqueue(id, 'explicit', { onPrinted })),
    );
  }

  /**
   * QUI-1333 r4 — la marca es idempotente en el backend (`manual_printed_at`
   * solo se escribe la primera vez): se reintenta ante un fallo de red y, si
   * aun así no queda, se avisa con un toast (la hoja ya salió; nada se bloquea).
   */
  private markManualPrint(ticketId: number): void {
    this.ticketsApi
      .markManualPrint([ticketId])
      .pipe(
        retry({
          count: KitchenTicketPrintService.MANUAL_MARK_RETRIES,
          delay: KitchenTicketPrintService.MANUAL_MARK_RETRY_DELAY_MS,
        }),
      )
      .subscribe({
        error: (err: unknown) => {
          console.error('[KitchenTicketPrint] no se pudo marcar la impresión manual', { ticketId, err });
          this.toast.warning(kitchenManualPrintMarkFailed(ticketId));
        },
      });
  }

  private async claimAndPrint(
    ticketIds: number[],
    onFailure?: PrintFailureHandler,
    /** Sin la opción encendida, una pregunta sin respuesta no deja a cocina sin comanda. */
    printIfUnknown = false,
  ): Promise<void> {
    if (ticketIds.length === 0) return;
    let claimed: number[];
    try {
      claimed = await firstValueFrom(
        this.ticketsApi
          .claimFirePrint(ticketIds)
          .pipe(timeout(KitchenTicketPrintService.CLAIM_TIMEOUT_MS)),
      );
    } catch (err) {
      console.error('[KitchenTicketPrint] no se pudo reclamar la impresion', { ticketIds, err });
      if (!printIfUnknown) {
        // El envío a cocina ya ocurrió: solo se avisa.
        this.reportFailure(ticketIds[0], onFailure);
        return;
      }
      claimed = ticketIds;
    }
    for (const id of this.collapseForMode(claimed)) {
      this.enqueue(id, 'automatic', {
        onFailure,
        ...(this.printsOnlyNew() && { documentId: `${id}:round` }),
      });
    }
  }

  /**
   * En cocina fisica el backend devuelve, para cualquier ticket de la orden, una
   * sola hoja con todos los items vivos: se manda un unico render (primer id
   * valido). En virtual e hibrida se conserva la lista deduplicada (una
   * comanda por estacion).
   */
  private collapseForMode(ticketIds: Array<number | null | undefined>): number[] {
    const valid = Array.from(
      new Set(ticketIds.filter((id): id is number => id != null)),
    );
    return this.isPhysicalKitchen() ? valid.slice(0, 1) : valid;
  }

  private enqueue(
    ticketId: number,
    trigger: PrintTrigger,
    opts: EnqueueOptions = {},
  ): Promise<void> {
    this.printChain = this.printChain
      .then(() => this.printOne(ticketId, trigger, opts))
      .catch(() => undefined);
    return this.printChain;
  }

  private async printOne(
    ticketId: number,
    trigger: PrintTrigger,
    { onFailure, onPrinted, documentId = ticketId, quiet }: EnqueueOptions,
  ): Promise<void> {
    try {
      const result = await this.documentPrint.printViaGateway({
        formatType: 'kitchen_ticket',
        documentId,
        title: `Comanda #${ticketId}`,
        trigger,
        timeoutMs: KitchenTicketPrintService.PRINT_REQUEST_TIMEOUT_MS,
        throwIfUnanswered: true,
        ...(quiet && { quiet }),
      });
      // `null` = el gateway fallo o el formato esta inactivo (sin fallback).
      // Un resultado con documents 0 en 'automatic' = el comercio no
      // auto-imprime (silencio); en 'explicit' es una hoja que no salió, salvo que
      // la persona haya cerrado la pregunta de dónde imprimir (`announced`).
      if (result === null || (trigger === 'explicit' && result.documents === 0 && !result.announced)) {
        this.reportFailure(ticketId, onFailure);
      } else if (result.documents > 0) {
        onPrinted?.(ticketId);
      }
    } catch (err) {
      console.error('[KitchenTicketPrint] fallo la impresion', { ticketId, err });
      this.reportFailure(ticketId, onFailure, err);
    }
  }

  private reportFailure(
    ticketId: number,
    onFailure?: PrintFailureHandler,
    error?: unknown,
  ): void {
    if (onFailure) onFailure(ticketId, error);
    else this.toast.error(kitchenPrintFailureText(error, 'No se pudo imprimir la comanda'));
  }

  private isDuplicateAutoPrint(ticketId: number): boolean {
    const now = Date.now();
    const last = this.recentAutoPrints.get(ticketId);
    if (last !== undefined && now - last < KitchenTicketPrintService.AUTO_DEDUP_WINDOW_MS) {
      return true;
    }
    this.recentAutoPrints.set(ticketId, now);
    if (this.recentAutoPrints.size > 200) {
      const cutoff = now - KitchenTicketPrintService.AUTO_DEDUP_WINDOW_MS;
      for (const [k, t] of this.recentAutoPrints) {
        if (t < cutoff) this.recentAutoPrints.delete(k);
      }
    }
    return false;
  }
}
