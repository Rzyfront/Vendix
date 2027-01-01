import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription } from 'rxjs';

import { injectAiJobProgress } from '../../utils/ai-job-progress';
import { AiJobProgressComponent } from '../ai-job-progress/ai-job-progress.component';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import {
  SUPPORT_SCAN_MAX_FILES,
  SUPPORT_SCAN_MAX_FILE_BYTES,
  SUPPORT_SCAN_TEXT_MAX,
  SUPPORT_SCAN_TYPES,
  SupportDocumentScanOutcome,
  SupportDocumentScanResult,
  SupportDocumentScanService,
} from './support-document-scan.service';

/**
 * QUI-1548 — «Llenar con IA» del documento soporte: un archivo (PDF o foto) o
 * texto pegado. Entrega la propuesta por `scanned` y la pantalla llena el
 * formulario, que es donde la persona revisa. Aquí queda qué no se encontró.
 *
 * Móntalo solo mientras la ventana está abierta: al abrirse retoma la lectura
 * que siguió en curso.
 */
@Component({
  selector: 'app-support-document-ai-panel',
  standalone: true,
  imports: [AiJobProgressComponent, ButtonComponent, IconComponent],
  host: { class: 'block' },
  template: `
    <section
      class="space-y-3 rounded-xl border border-border bg-surface p-3"
      aria-label="Llenar con IA"
      data-testid="support-document-ai-panel"
    >
      <div class="flex items-start gap-2">
        <span
          class="vx-ai-badge inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
          aria-hidden="true"
        >
          <app-icon name="sparkles" [size]="16" />
        </span>
        <div class="min-w-0">
          <p class="text-sm font-semibold text-text-primary">Llenar con IA</p>
          <p class="text-xs text-text-secondary">
            Sube la cuenta de cobro, cotización o factura, o pega el texto. Tú
            revisas antes de crear; nada se envía a la DIAN.
          </p>
        </div>
      </div>

      @if (scanning() || failed()) {
        <app-ai-job-progress
          [progress]="progress"
          [showRetry]="hasInput()"
          (retry)="start()"
        />
        <app-button variant="outline" size="sm" (clicked)="cancel()">
          {{ scanning() ? 'Cancelar lectura' : 'Cambiar archivo o texto' }}
        </app-button>
      } @else if (result(); as r) {
        <div class="space-y-2 text-sm" role="status" data-testid="support-scan-result">
          <p class="font-medium text-text-primary">
            {{
              r.readable
                ? 'Listo: llenamos lo que encontramos. Revisa los datos antes de crear.'
                : 'No entendimos el documento. Llena los datos a mano o prueba con otro archivo.'
            }}
          </p>
          @if (r.missing.length > 0) {
            <div class="rounded-lg border border-warning/40 bg-warning-light p-3">
              <p class="font-medium text-text-primary">
                No lo encontramos en el documento; complétalo tú:
              </p>
              <ul class="list-disc pl-5 text-text-primary">
                @for (item of r.missing; track item.field) {
                  <li>{{ item.label }}</li>
                }
              </ul>
            </div>
          }
          @if (r.warnings.length > 0) {
            <ul class="list-disc pl-5 text-text-secondary">
              @for (warning of r.warnings; track $index) {
                <li>{{ warning }}</li>
              }
            </ul>
          }
        </div>
        <app-button variant="outline" size="sm" [disabled]="disabled()" (clicked)="again()">
          Leer otro documento
        </app-button>
      } @else {
        <button
          type="button"
          class="flex w-full flex-col items-center justify-center rounded-xl border-2 border-dashed p-4 text-center transition-colors focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)] disabled:opacity-60"
          [class]="
            dragging()
              ? 'border-primary bg-surface-hover'
              : 'border-border hover:border-primary'
          "
          [disabled]="disabled()"
          (click)="fileInput.click()"
          (dragover)="onDrag($event, true)"
          (dragleave)="onDrag($event, false)"
          (drop)="onDrop($event)"
        >
          <app-icon name="upload-cloud" [size]="22" class="text-primary" />
          <span class="mt-1 text-sm font-semibold text-text-primary">
            {{ files().length ? 'Agregar otro archivo' : 'Arrastra el archivo o haz clic para elegirlo' }}
          </span>
          <span class="text-xs text-text-secondary">
            PDF o foto · hasta {{ maxFiles }} archivos de 10 MB (puedes sumar el
            RUT del proveedor)
          </span>
        </button>
        <input
          #fileInput
          type="file"
          class="hidden"
          multiple
          [accept]="accept"
          aria-label="Archivos de la compra"
          (change)="onPick()"
        />

        @for (file of files(); track file; let i = $index) {
          <div class="flex items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-sm">
            <app-icon name="file-text" [size]="16" class="shrink-0 text-text-secondary" />
            <span class="min-w-0 flex-1 truncate">{{ file.name }}</span>
            <app-button
              variant="ghost"
              size="sm"
              [ariaLabel]="'Quitar ' + file.name"
              (clicked)="removeFile(i)"
            >
              <app-icon slot="icon" name="x" [size]="14" />
            </app-button>
          </div>
        }

        <label class="block text-xs font-medium text-text-secondary">
          O pega el texto
          <textarea
            rows="2"
            class="mt-1 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm font-normal text-text-primary focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)]"
            placeholder="Ej.: Juan Pérez, NIT 1.020.304.050, arreglo de la fachada, $800.000"
            [attr.maxlength]="textMax"
            [disabled]="disabled()"
            [value]="text()"
            (input)="onText($event)"
          ></textarea>
        </label>

        @if (problem(); as message) {
          <p class="text-xs text-error" role="alert">{{ message }}</p>
        }

        <app-button
          variant="ai"
          size="sm"
          [disabled]="disabled() || !hasInput()"
          (clicked)="start()"
        >
          <app-icon slot="icon" name="sparkles" [size]="14" />
          Leer y llenar
        </app-button>
      }
    </section>
  `,
})
export class SupportDocumentAiPanelComponent implements OnInit {
  private readonly scanner = inject(SupportDocumentScanService);
  private readonly destroyRef = inject(DestroyRef);
  readonly progress = injectAiJobProgress({ kind: 'support_document_draft' });

  /** `SUPPORT_SCAN_STORE_PATH` o `SUPPORT_SCAN_PLATFORM_PATH`. */
  readonly path = input.required<string>();
  readonly disabled = input(false);
  readonly scanned = output<SupportDocumentScanOutcome>();

  readonly maxFiles = SUPPORT_SCAN_MAX_FILES;
  readonly textMax = SUPPORT_SCAN_TEXT_MAX;
  readonly accept = SUPPORT_SCAN_TYPES.join(',');

  readonly files = signal<File[]>([]);
  readonly text = signal('');
  readonly problem = signal<string | null>(null);
  readonly dragging = signal(false);
  readonly scanning = signal(false);
  readonly failed = signal(false);
  readonly result = signal<SupportDocumentScanResult | null>(null);
  readonly hasInput = computed(
    () => this.files().length > 0 || this.text().trim().length > 0,
  );

  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private request?: Subscription;

  ngOnInit(): void {
    const pending = this.scanner.resume(this.path(), { progress: this.progress });
    if (pending) this.listen(pending, [], true);
  }

  onPick(): void {
    const picker = this.picker()?.nativeElement;
    if (!picker) return;
    this.addFiles(Array.from(picker.files ?? []));
    // Sin esto, elegir de nuevo el mismo archivo no dispara `change`.
    picker.value = '';
  }

  onDrag(event: DragEvent, over: boolean): void {
    event.preventDefault();
    this.dragging.set(over);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragging.set(false);
    if (!this.disabled()) this.addFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  onText(event: Event): void {
    this.text.set((event.target as HTMLTextAreaElement).value);
  }

  removeFile(index: number): void {
    this.files.update((files) => files.filter((_, i) => i !== index));
    this.problem.set(null);
  }

  /** Agrega lo que sirve y dice por qué quedó fuera lo demás. */
  addFiles(incoming: File[]): void {
    const problems: string[] = [];
    const files = [...this.files()];
    for (const file of incoming) {
      if (!SUPPORT_SCAN_TYPES.includes(file.type)) {
        problems.push(`${file.name}: usa un PDF o una foto JPG, PNG o WebP.`);
      } else if (file.size > SUPPORT_SCAN_MAX_FILE_BYTES) {
        problems.push(`${file.name}: pesa más de 10 MB.`);
      } else if (files.length >= this.maxFiles) {
        problems.push(`${file.name}: máximo ${this.maxFiles} archivos.`);
      } else {
        files.push(file);
      }
    }
    this.files.set(files);
    this.problem.set(problems.join(' ') || null);
  }

  start(): void {
    if (this.scanning() || this.disabled() || !this.hasInput()) return;
    const files = this.files();
    this.progress.reset();
    this.progress.setSize(Math.max(1, files.length));
    this.listen(
      this.scanner.scan(this.path(), files, this.text(), {
        progress: this.progress,
      }),
      files,
    );
  }

  /** Descarta la lectura y vuelve al archivo y al texto, que se conservan. */
  cancel(): void {
    this.request?.unsubscribe();
    this.scanner.forget(this.path());
    this.progress.reset();
    this.scanning.set(false);
    this.failed.set(false);
  }

  again(): void {
    this.result.set(null);
    this.files.set([]);
    this.text.set('');
    this.problem.set(null);
    this.progress.reset();
  }

  private listen(
    source: Observable<SupportDocumentScanResult>,
    files: File[],
    resumed = false,
  ): void {
    this.request?.unsubscribe();
    this.failed.set(false);
    this.scanning.set(true);
    this.request = source.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result) => {
        this.scanning.set(false);
        this.result.set(result);
        this.scanned.emit({ result, files, resumed });
      },
      // La barra explica el fallo; el archivo y el texto se conservan.
      error: () => {
        this.scanning.set(false);
        this.failed.set(true);
      },
    });
  }
}
