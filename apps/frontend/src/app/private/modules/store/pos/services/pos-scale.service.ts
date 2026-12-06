import {
  Injectable,
  OnDestroy,
  EnvironmentInjector,
  ApplicationRef,
  createComponent,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import {
  ScaleDeviceConfig,
  ScaleConnectionStatus,
} from '../../../../../core/models/store-settings.interface';
import { PosScaleWeightModalComponent } from '../components/pos-scale-weight-modal.component';
import {
  ManualWeighResult,
  PosManualWeightModalComponent,
} from '../components/pos-manual-weight-modal.component';
import { ManualWeighUnit } from '../utils/manual-weigh.util';

export interface ScaleWeightData {
  title: string;
  message: string;
  weightUnit: string;
  allowManualFallback: boolean;
}

export interface ManualWeightData {
  title: string;
  message: string;
  /**
   * UoMs elegibles (principal marcada). Una sola = sin selector.
   * `factorToBase` va POR UNIDAD DE STOCK (ver el modal).
   */
  units: ManualWeighUnit[];
  /** Precio por unidad de stock, para el total en vivo. Null = sin total. */
  pricePerStockUnit: number | null;
  /** Precio por principal (flujo de peso legado; se usa si el anterior es null). */
  pricePerPrincipal?: number | null;
  /** Código de la unidad de stock (línea "descuenta N g"). */
  stockUnitCode?: string;
  /** Cantidad inicial (edición). Vacío = campo vacío con foco. */
  initialAmount?: string;
  /** Unidad inicial (edición). */
  initialUnitCode?: string;
  confirmText?: string;
  /** Apagar la exigencia de stock (flujo de peso legado). */
  enforceStockQuantity?: boolean;
  /** Tope en la principal (999 en masa); `null` = sin tope. Omitido = 999. */
  maxAmount?: number | null;
  /**
   * QUI-1148 — unidades de stock disponibles; deshabilita la caja/docena que
   * no alcanza completa. Omitido/null = sin tope.
   */
  availableStock?: number | null;
}

const DEFAULT_CONFIG: ScaleDeviceConfig = {
  baud_rate: 9600,
  data_bits: 8,
  stop_bits: 1,
  parity: 'none',
  protocol: 'generic',
};

const STABILITY_TOLERANCE = 0.002;
const STABILITY_READINGS = 3;

@Injectable({ providedIn: 'root' })
export class PosScaleService implements OnDestroy {
  private destroyRef = inject(DestroyRef);
  private readonly _weight = signal<number>(0);
  private readonly _status = signal<ScaleConnectionStatus>('disconnected');
  private readonly _stable = signal<boolean>(false);

  readonly weight = this._weight.asReadonly();
  /**
   * Unidad en la que la báscula EMITE (`pos.scale.default_weight_unit`).
   * La lectura llega en esta unidad, no en la principal del producto
   * (PR #1062, error 2): el llamador la convierte antes de usarla.
   */
  private readonly _readingUnit = signal<string>('kg');
  readonly readingUnit = this._readingUnit.asReadonly();
  readonly status = this._status.asReadonly();
  readonly stable = this._stable.asReadonly();

  private config: ScaleDeviceConfig = { ...DEFAULT_CONFIG };
  private port: SerialPort | null = null;
  private reader: ReadableStreamDefaultReader<string> | null = null;
  private readLoopAbortController: AbortController | null = null;
  private recentReadings: number[] = [];

  constructor(
    private injector: EnvironmentInjector,
    private appRef: ApplicationRef,
  ) {}

  isWebSerialSupported(): boolean {
    return 'serial' in navigator;
  }

  setReadingUnit(code: string | null | undefined): void {
    this._readingUnit.set(code || 'kg');
  }

  configure(config: Partial<ScaleDeviceConfig>): void {
    this.config = { ...this.config, ...config };
  }

  async connect(): Promise<boolean> {
    if (!this.isWebSerialSupported()) return false;
    if (this.port) await this.disconnect();

    this._status.set('connecting');

    try {
      this.port = await navigator.serial.requestPort();
      await this.port.open({
        baudRate: this.config.baud_rate,
        dataBits: this.config.data_bits,
        stopBits: this.config.stop_bits,
        parity: this.config.parity,
      });

      this._status.set('connected');
      this.startReadLoop();
      return true;
    } catch (err) {
      this._status.set(
        err instanceof DOMException && err.name === 'NotFoundError'
          ? 'disconnected'
          : 'error',
      );
      this.port = null;
      return false;
    }
  }

  async disconnect(): Promise<void> {
    this.readLoopAbortController?.abort();
    this.readLoopAbortController = null;

    try {
      await this.reader?.cancel();
    } catch {
      // reader may already be closed
    }
    this.reader = null;

    try {
      await this.port?.close();
    } catch {
      // port may already be closed
    }
    this.port = null;

    this._weight.set(0);
    this._stable.set(false);
    this.recentReadings = [];
    this._status.set('disconnected');
  }

  isConnected(): boolean {
    return this._status() === 'connected';
  }

  getCurrentWeight(): number {
    return this._weight();
  }

  async tryAutoReconnect(): Promise<void> {
    if (!this.isWebSerialSupported()) return;

    try {
      const ports = await navigator.serial.getPorts();
      if (ports.length > 0) {
        this.port = ports[0];
        this._status.set('connecting');

        await this.port.open({
          baudRate: this.config.baud_rate,
          dataBits: this.config.data_bits,
          stopBits: this.config.stop_bits,
          parity: this.config.parity,
        });

        this._status.set('connected');
        this.startReadLoop();
      }
    } catch {
      this.port = null;
      this._status.set('disconnected');
    }
  }

  showWeightModal(data: ScaleWeightData): Promise<number | undefined> {
    return new Promise<number | undefined>((resolve) => {
      const componentRef = createComponent(PosScaleWeightModalComponent, {
        environmentInjector: this.injector,
      });

      componentRef.setInput('title', data.title);
      componentRef.setInput('message', data.message);
      componentRef.setInput('weightUnit', data.weightUnit);
      componentRef.setInput('allowManualFallback', data.allowManualFallback);

      const destroy = () => {
        this.appRef.detachView(componentRef.hostView);
        componentRef.destroy();
      };

      let sub: any;
      let subCancel: any;

      const cleanup = () => {
        sub?.unsubscribe();
        subCancel?.unsubscribe();
        destroy();
      };

      this.destroyRef.onDestroy(() => cleanup());

      sub = componentRef.instance.confirm.subscribe((weight: number) => {
        resolve(weight);
        cleanup();
      });

      subCancel = componentRef.instance.cancel.subscribe(() => {
        resolve(undefined);
        cleanup();
      });

      this.appRef.attachView(componentRef.hostView);
      const domElem = (componentRef.hostView as any)
        .rootNodes[0] as HTMLElement;
      document.body.appendChild(domElem);
    });
  }

  /**
   * QUI-978 — pesado manual multi-UoM. Mismo montaje dinámico que
   * `showWeightModal`; el confirm trae cantidad + unidad elegida + cantidad
   * convertida a la principal.
   */
  showManualWeightModal(
    data: ManualWeightData,
  ): Promise<ManualWeighResult | undefined> {
    return new Promise<ManualWeighResult | undefined>((resolve) => {
      const componentRef = createComponent(PosManualWeightModalComponent, {
        environmentInjector: this.injector,
      });

      componentRef.setInput('title', data.title);
      componentRef.setInput('message', data.message);
      componentRef.setInput('units', data.units);
      componentRef.setInput('pricePerStockUnit', data.pricePerStockUnit);
      if (data.pricePerPrincipal !== undefined) {
        componentRef.setInput('pricePerPrincipal', data.pricePerPrincipal);
      }
      if (data.stockUnitCode !== undefined) {
        componentRef.setInput('stockUnitCode', data.stockUnitCode);
      }
      if (data.initialAmount !== undefined) {
        componentRef.setInput('initialAmount', data.initialAmount);
      }
      if (data.initialUnitCode !== undefined) {
        componentRef.setInput('initialUnitCode', data.initialUnitCode);
      }
      if (data.enforceStockQuantity !== undefined) {
        componentRef.setInput('enforceStockQuantity', data.enforceStockQuantity);
      }
      if (data.confirmText !== undefined) {
        componentRef.setInput('confirmText', data.confirmText);
      }
      if (data.maxAmount !== undefined) {
        componentRef.setInput('maxAmount', data.maxAmount);
      }
      if (data.availableStock !== undefined) {
        componentRef.setInput('availableStock', data.availableStock);
      }

      const destroy = () => {
        this.appRef.detachView(componentRef.hostView);
        componentRef.destroy();
      };

      let sub: any;
      let subCancel: any;

      const cleanup = () => {
        sub?.unsubscribe();
        subCancel?.unsubscribe();
        destroy();
      };

      this.destroyRef.onDestroy(() => cleanup());

      sub = componentRef.instance.confirm.subscribe(
        (result: ManualWeighResult) => {
          resolve(result);
          cleanup();
        },
      );

      subCancel = componentRef.instance.cancel.subscribe(() => {
        resolve(undefined);
        cleanup();
      });

      this.appRef.attachView(componentRef.hostView);
      const domElem = (componentRef.hostView as any)
        .rootNodes[0] as HTMLElement;
      document.body.appendChild(domElem);
    });
  }

  ngOnDestroy(): void {
    this.disconnect();
  }

  // --- Private ---

  private startReadLoop(): void {
    if (!this.port?.readable) return;

    this.readLoopAbortController = new AbortController();
    const textDecoder = new TextDecoderStream();
    const readableStreamClosed = this.port.readable
      .pipeTo(textDecoder.writable as WritableStream<Uint8Array<ArrayBufferLike>>, {
        signal: this.readLoopAbortController.signal,
      })
      .catch(() => {
        // Stream aborted or port disconnected
      });

    this.reader = textDecoder.readable.getReader();
    this.readLoop(readableStreamClosed);
  }

  private async readLoop(streamClosed: Promise<void>): Promise<void> {
    let lineBuffer = '';

    try {
      while (this.reader) {
        const { value, done } = await this.reader.read();
        if (done) break;

        lineBuffer += value;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) this.parseLine(trimmed);
        }
      }
    } catch {
      // Read error — port likely disconnected
    }

    this.reader = null;
    await streamClosed;

    if (this._status() === 'connected') {
      this._status.set('error');
    }
  }

  private parseLine(line: string): void {
    let weight: number | null = null;
    let isStable = false;

    switch (this.config.protocol) {
      case 'cas':
        ({ weight, isStable } = this.parseCas(line));
        break;
      case 'ohaus':
        ({ weight, isStable } = this.parseOhaus(line));
        break;
      default:
        ({ weight, isStable } = this.parseGeneric(line));
        break;
    }

    if (weight !== null && !isNaN(weight)) {
      this._weight.set(weight);
      this.updateStability(weight, isStable);
    }
  }

  private parseGeneric(line: string): {
    weight: number | null;
    isStable: boolean;
  } {
    const match = line.match(/([+-]?\d+\.?\d*)\s*(kg|g|lb)?/i);
    if (!match) return { weight: null, isStable: false };

    return {
      weight: parseFloat(match[1]),
      isStable: /\bST\b/i.test(line) || /\bstable\b/i.test(line),
    };
  }

  private parseCas(line: string): { weight: number | null; isStable: boolean } {
    // Format: ST,GS,  0.500,kg  or  US,GS,  0.500,kg
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 3) return { weight: null, isStable: false };

    return {
      weight: parseFloat(parts[2]),
      isStable: parts[0] === 'ST',
    };
  }

  private parseOhaus(line: string): {
    weight: number | null;
    isStable: boolean;
  } {
    // Format similar to CAS: indicator, mode, weight, unit
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 3) return { weight: null, isStable: false };

    const weightStr = parts.find((p) => /^[+-]?\d+\.?\d*$/.test(p));
    return {
      weight: weightStr ? parseFloat(weightStr) : null,
      isStable: /\bST\b/i.test(parts[0]) || /\bstable\b/i.test(parts[0]),
    };
  }

  private updateStability(weight: number, protocolStable: boolean): void {
    this.recentReadings.push(weight);
    if (this.recentReadings.length > STABILITY_READINGS) {
      this.recentReadings.shift();
    }

    if (protocolStable) {
      this._stable.set(true);
      return;
    }

    // Check if last N readings are within tolerance
    if (this.recentReadings.length >= STABILITY_READINGS) {
      const max = Math.max(...this.recentReadings);
      const min = Math.min(...this.recentReadings);
      this._stable.set(max - min <= STABILITY_TOLERANCE);
    } else {
      this._stable.set(false);
    }
  }
}
