import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';

import {
  CustomerBulkUploadModalComponent,
  collectCustomerRowWarnings,
  detectCustomerRowIssues,
  diagnoseEmptyCustomerFile,
} from './bulk-upload-modal.component';
import { CustomersService } from '../../services/customers.service';
import { BulkUploadLogService } from '../../../bulk-uploads/services/bulk-upload-log.service';
import { BulkUploadJobService } from '../../../bulk-uploads/services/bulk-upload-job.service';
import {
  BulkUploadJobResultRow,
  BulkUploadJobView,
} from '../../../bulk-uploads/bulk-upload-log.interface';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components';

/**
 * QUI-1009 (T4, S2) — la carga de clientes corre como trabajo del servidor:
 * el modal encola, sigue el avance, se retoma al reabrir y NO reintenta solo
 * (la carga de clientes no es idempotente): «Reintentar lote» es manual.
 */
describe('CustomerBulkUploadModalComponent — carga durable en servidor (QUI-1009)', () => {
  let fixture: ComponentFixture<CustomerBulkUploadModalComponent>;
  let component: CustomerBulkUploadModalComponent;
  let jobs: jasmine.SpyObj<BulkUploadJobService>;
  let log: jasmine.SpyObj<BulkUploadLogService>;
  let dialog: jasmine.SpyObj<DialogService>;
  const toast = jasmine.createSpyObj<ToastService>('ToastService', [
    'success',
    'warning',
    'error',
    'info',
  ]);

  const view = (over: Partial<BulkUploadJobView> = {}): BulkUploadJobView => ({
    id: 7,
    upload_type: 'customers',
    status: 'running',
    file_name: 'clientes.xlsx',
    user_id: 1,
    total_rows: 400,
    processed_rows: 0,
    successful_rows: 0,
    failed_rows: 0,
    skipped_rows: 0,
    created_rows: null,
    batch_current: 0,
    batch_total: 4,
    retry: null,
    error: null,
    incident_ticket_number: null,
    can_retry: false,
    auto_retry: false,
    created_at: '2026-11-17T09:59:00Z',
    started_at: '2026-11-17T09:59:30Z',
    finished_at: null,
    deadline_at: null,
    ...over,
  });

  const rows = (n: number): BulkUploadJobResultRow[] =>
    Array.from({ length: n }, (_, i) => ({
      row_number: i + 2,
      status: 'success',
      message: 'Cliente creado exitosamente',
    }));

  const open = () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
  };

  beforeEach(async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-11-17T10:00:00Z'));
    toast.success.calls.reset();
    toast.warning.calls.reset();
    toast.error.calls.reset();
    toast.info.calls.reset();

    jobs = jasmine.createSpyObj<BulkUploadJobService>('BulkUploadJobService', [
      'enqueue',
      'get',
      'getResults',
      'retry',
      'watch',
      'findResumable',
      'remember',
      'forget',
    ]);
    jobs.findResumable.and.returnValue(of(null));
    jobs.getResults.and.returnValue(of([]));
    log = jasmine.createSpyObj<BulkUploadLogService>('BulkUploadLogService', [
      'confirmFileIsNew',
      'fingerprint',
      'register',
    ]);
    log.confirmFileIsNew.and.resolveTo(true);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);

    await TestBed.configureTestingModule({
      imports: [CustomerBulkUploadModalComponent],
      providers: [
        { provide: CustomersService, useValue: {} },
        { provide: BulkUploadLogService, useValue: log },
        { provide: BulkUploadJobService, useValue: jobs },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
      ],
    })
      .overrideComponent(CustomerBulkUploadModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(CustomerBulkUploadModalComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  const parsed = () =>
    component.parsedData.set([
      { row_number: 2, first_name: 'Ana', email: ' ana@x.co ' },
      { row_number: 3, first_name: 'Luis', email: '  ' },
    ]);

  it('reabrir con un trabajo corriendo abre en el progreso «Procesando lote 2/4 (100/400)» sin encolar', () => {
    const running = view({ batch_current: 1, processed_rows: 100 });
    jobs.findResumable.and.returnValue(of(running));
    jobs.watch.and.returnValue(new Observable<BulkUploadJobView>());

    open();

    expect(jobs.findResumable).toHaveBeenCalledWith('customers');
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(component.currentStep()).toBe(2);
    expect(component.isActive()).toBeTrue();
    expect(component.progressLabel()).toBe('Procesando lote 2/4 (100/400)');
    expect(component.progressPercent()).toBe(25);
    expect(component.clock.totalBatches()).toBe(4);
    expect(jobs.watch).toHaveBeenCalledWith(7, jasmine.any(Function));
  });

  it('antes de terminar el primer lote muestra «Preparando el primer lote…», no «1/0»', () => {
    jobs.findResumable.and.returnValue(
      of(view({ batch_current: 0, batch_total: 0, processed_rows: 0, total_rows: 0 })),
    );
    jobs.watch.and.returnValue(new Observable<BulkUploadJobView>());
    open();
    expect(component.progressLabel()).toBe('Preparando el primer lote…');
  });

  it('un trabajo en cola muestra «En cola…»', () => {
    jobs.findResumable.and.returnValue(of(view({ status: 'queued' })));
    jobs.watch.and.returnValue(new Observable<BulkUploadJobView>());
    open();
    expect(component.progressLabel()).toBe('En cola…');
  });

  it('sin carga pendiente (o con error) abre el primer paso normal', () => {
    jobs.findResumable.and.returnValue(throwError(() => new Error('boom')));
    open();
    expect(component.checkingResumable()).toBeFalse();
    expect(component.currentStep()).toBe(0);
    expect(component.job()).toBeNull();
  });

  it('un resultado terminal recordado se muestra sin vigilar y cerrar lo olvida', () => {
    jobs.findResumable.and.returnValue(
      of(view({ status: 'completed', processed_rows: 400, successful_rows: 400 })),
    );
    jobs.getResults.and.returnValue(of(rows(3)));
    open();

    expect(jobs.watch).not.toHaveBeenCalled();
    expect(component.uploadResults()!.successful).toBe(400);
    expect(component.uploadResults()!.results.length).toBe(3);

    component.onCancel();
    expect(jobs.forget).toHaveBeenCalledWith('customers');
  });

  it('Cargar encola todas las filas con file_name/file_hash, no registra el log y muestra el resultado', async () => {
    parsed();
    (component as unknown as { fileName: string }).fileName = 'clientes.xlsx';
    (component as unknown as { fileHashPromise: Promise<string | null> }).fileHashPromise =
      Promise.resolve('hash-1');
    jobs.enqueue.and.returnValue(of(view({ status: 'queued' })));
    jobs.watch.and.callFake((_id, onProgress) => {
      onProgress(view({ batch_current: 0, processed_rows: 1 }));
      return of(
        view({
          status: 'completed',
          processed_rows: 2,
          successful_rows: 2,
          batch_current: 1,
          batch_total: 1,
        }),
      );
    });
    jobs.getResults.and.returnValue(of(rows(2)));

    await component.confirmUpload();

    expect(jobs.enqueue).toHaveBeenCalledWith('customers', {
      customers: [
        { row_number: 2, first_name: 'Ana', email: 'ana@x.co' },
        { row_number: 3, first_name: 'Luis' },
      ],
      file_name: 'clientes.xlsx',
      file_hash: 'hash-1',
    });
    expect(log.register).not.toHaveBeenCalled();
    expect(component.currentStep()).toBe(2);
    expect(component.isActive()).toBeFalse();
    expect(component.hasBulkResults()).toBeTrue();
    expect(component.uploadResults()!.successful).toBe(2);
    expect(component.uploadResults()!.results.length).toBe(2);
    expect(toast.success).toHaveBeenCalled();
  });

  it('no encola si la persona rechaza el aviso de archivo repetido', async () => {
    parsed();
    log.confirmFileIsNew.and.resolveTo(false);
    await component.confirmUpload();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('falla técnica con reintento posible: ticket, conteos y «Reintentar lote» manual con confirmación', async () => {
    const failed = view({
      status: 'failed',
      processed_rows: 100,
      successful_rows: 100,
      batch_current: 1,
      error: { kind: 'technical', code: 'X', message: 'Falla de plataforma' },
      incident_ticket_number: 'INC-20261117-ABC123',
      can_retry: true,
    });
    jobs.findResumable.and.returnValue(of(failed));
    jobs.getResults.and.returnValue(of(rows(100)));
    open();

    // Nada se reintentó solo.
    expect(jobs.retry).not.toHaveBeenCalled();
    expect(jobs.watch).not.toHaveBeenCalled();
    expect(component.job()!.incident_ticket_number).toBe('INC-20261117-ABC123');
    expect(component.job()!.can_retry).toBeTrue();
    expect(component.uploadResults()!.results.length).toBe(100);

    jobs.retry.and.returnValue(of(view({ status: 'queued', batch_current: 1 })));
    jobs.watch.and.returnValue(new Observable<BulkUploadJobView>());
    await component.retryUpload();

    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(jobs.retry).toHaveBeenCalledOnceWith(7);
    expect(jobs.watch).toHaveBeenCalledWith(7, jasmine.any(Function));
    expect(component.isActive()).toBeTrue();
    expect(component.uploadResults()).toBeNull();
  });

  it('falla técnica recordada: «Subir otro archivo» la olvida y vuelve al inicio sin reenviar el lote', () => {
    jobs.findResumable.and.returnValue(
      of(
        view({
          status: 'failed',
          processed_rows: 100,
          error: { kind: 'technical', code: 'X', message: 'Falla de plataforma' },
          can_retry: true,
        }),
      ),
    );
    jobs.getResults.and.returnValue(of(rows(100)));
    const closed = spyOn(component.isOpenChange, 'emit');
    open();
    fixture.detectChanges();

    // La plantilla está vacía en este spec: se prueba el manejador del botón.
    component.discardJob();
    fixture.detectChanges();

    expect(jobs.forget).toHaveBeenCalledOnceWith('customers');
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(jobs.retry).not.toHaveBeenCalled();
    expect(component.job()).toBeNull();
    expect(component.currentStep()).toBe(0);
    expect(closed).not.toHaveBeenCalled();
  });

  it('cancelar la confirmación no reintenta', async () => {
    jobs.findResumable.and.returnValue(
      of(
        view({
          status: 'failed',
          error: { kind: 'technical', code: null, message: 'x' },
          can_retry: true,
        }),
      ),
    );
    open();
    dialog.confirm.and.resolveTo(false);
    await component.retryUpload();
    expect(jobs.retry).not.toHaveBeenCalled();
  });

  it('falla de datos: «Corrige tu archivo» y no hay reintento', async () => {
    jobs.findResumable.and.returnValue(
      of(
        view({
          status: 'failed',
          processed_rows: 100,
          error: { kind: 'data', code: 'X', message: 'Correo inválido en la fila 7' },
          can_retry: false,
        }),
      ),
    );
    open();

    const j = component.job()!;
    expect(j.status).toBe('failed');
    expect(j.error!.kind).toBe('data');
    expect(j.can_retry).toBeFalse();
    await component.retryUpload();
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(jobs.retry).not.toHaveBeenCalled();
  });

  it('409 BULK_JOB_ALREADY_ACTIVE avisa y carga el trabajo activo en el progreso', async () => {
    parsed();
    const conflict = new HttpErrorResponse({
      status: 409,
      error: {
        error_code: 'BULK_JOB_ALREADY_ACTIVE',
        message: 'Ya hay una carga',
        details: { job_id: 9 },
      },
    });
    jobs.enqueue.and.returnValue(throwError(() => conflict));
    jobs.get.and.returnValue(of(view({ id: 9, batch_current: 2, processed_rows: 200 })));
    jobs.watch.and.returnValue(new Observable<BulkUploadJobView>());

    await component.confirmUpload();

    expect(toast.info).toHaveBeenCalledWith('Ya hay una carga de clientes en curso');
    expect(jobs.get).toHaveBeenCalledWith(9);
    expect(jobs.watch).toHaveBeenCalledWith(9, jasmine.any(Function));
    expect(component.currentStep()).toBe(2);
    expect(component.progressLabel()).toBe('Procesando lote 3/4 (200/400)');
  });

  it('otro error al encolar muestra el mensaje y deja el paso de verificación', async () => {
    parsed();
    component.currentStep.set(1);
    jobs.enqueue.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 503,
            error: { error_code: 'BULK_JOB_ENQUEUE_FAILED', message: 'Sin cola' },
          }),
      ),
    );

    await component.confirmUpload();

    expect(component.currentStep()).toBe(1);
    expect(component.isUploading()).toBeFalse();
    expect(component.uploadError()).toBeTruthy();
    expect(jobs.watch).not.toHaveBeenCalled();
  });

  it('cerrar mientras corre solo deja de vigilar y no olvida el trabajo', () => {
    jobs.findResumable.and.returnValue(of(view()));
    jobs.watch.and.returnValue(new Observable<BulkUploadJobView>());
    open();
    component.onCancel();
    expect(jobs.forget).not.toHaveBeenCalled();
    expect(component.job()).toBeNull();
    expect(component.currentStep()).toBe(0);
  });
});

/**
 * QUI-1048 — el paso «Verificar» marca, antes de procesar, las filas con
 * correo de formato inválido y los correos repetidos dentro del archivo.
 */
describe('detectCustomerRowIssues (QUI-1048)', () => {
  it('marca el correo con formato inválido con su fila y motivo', () => {
    const issues = detectCustomerRowIssues([
      { row_number: 2, first_name: 'Ana', email: 'ana@x.co' },
      { row_number: 3, first_name: 'Luis', last_name: 'Gil', email: 'luis@@x' },
      { row_number: 4, first_name: 'Eva', email: 'eva sin arroba.com' },
    ]);
    expect(issues.map((i) => [i.row_number, i.kind])).toEqual([
      [3, 'invalid_email'],
      [4, 'invalid_email'],
    ]);
    expect(issues[0].name).toBe('Luis Gil');
    expect(issues[0].message).toBe('correo "luis@@x" con formato inválido');
  });

  it('marca el correo repetido (sin distinguir mayúsculas ni espacios); la primera aparición es válida', () => {
    const issues = detectCustomerRowIssues([
      { row_number: 2, first_name: 'Ana', document_number: '1', email: 'ana@x.co' },
      { row_number: 3, first_name: 'Otra', document_number: '2', email: ' ANA@X.CO ' },
    ]);
    expect(issues.length).toBe(1);
    expect(issues[0].row_number).toBe(3);
    expect(issues[0].kind).toBe('duplicate_email');
    expect(issues[0].message).toBe('correo "ANA@X.CO" repetido en el archivo');
  });

  it('una ubicación adicional (mismo documento) que repite el correo NO se marca', () => {
    const issues = detectCustomerRowIssues([
      { row_number: 2, legal_name: 'ACME', person_type: 'JURIDICA', document_number: '900123456-1', email: 'acme@x.co', address_line_1: 'Cra 1' },
      { row_number: 3, legal_name: 'ACME', person_type: 'JURIDICA', document_number: '900.123.456', email: 'acme@x.co', address_line_1: 'Cra 2' },
    ]);
    expect(issues).toEqual([]);
  });

  it('el correo vacío no es inválido ni duplicado', () => {
    const issues = detectCustomerRowIssues([
      { row_number: 2, first_name: 'Ana', email: '' },
      { row_number: 3, first_name: 'Luis' },
      { row_number: 4, first_name: 'Eva', email: '  ' },
    ]);
    expect(issues).toEqual([]);
  });
});

describe('CustomerBulkUploadModalComponent — Verificar marca filas problemáticas (QUI-1048)', () => {
  let component: CustomerBulkUploadModalComponent;

  beforeEach(async () => {
    const jobs = jasmine.createSpyObj<BulkUploadJobService>('BulkUploadJobService', ['findResumable']);
    jobs.findResumable.and.returnValue(of(null));
    await TestBed.configureTestingModule({
      imports: [CustomerBulkUploadModalComponent],
      providers: [
        { provide: CustomersService, useValue: {} },
        { provide: BulkUploadLogService, useValue: {} },
        { provide: BulkUploadJobService, useValue: jobs },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    })
      .overrideComponent(CustomerBulkUploadModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    component = TestBed.createComponent(CustomerBulkUploadModalComponent).componentInstance;
  });

  it('cuenta válidos / con correo inválido / con correo duplicado', () => {
    component.parsedData.set([
      { row_number: 2, first_name: 'Ana', document_number: '1', email: 'ana@x.co', address_line_1: 'Cl 1' },
      { row_number: 3, first_name: 'Ana', document_number: '1', email: 'ana@x.co', address_line_1: 'Cl 2' },
      { row_number: 4, first_name: 'Luis', document_number: '2', email: 'luis@' },
      { row_number: 5, first_name: 'Eva', document_number: '3', email: 'ANA@x.co' },
      { row_number: 6, first_name: 'Sin', document_number: '4', email: '' },
    ]);

    expect(component.customerGroups().length).toBe(4);
    expect(component.invalidEmailCount()).toBe(1);
    expect(component.duplicateEmailCount()).toBe(1);
    expect(component.problemCustomerCount()).toBe(2);
    expect(component.validCustomerCount()).toBe(2);
    expect(component.rowIssues().map((i) => i.row_number)).toEqual([4, 5]);
  });

  it('sin filas problemáticas todos los clientes son válidos', () => {
    component.parsedData.set([
      { row_number: 2, first_name: 'Ana', email: 'ana@x.co' },
      { row_number: 3, first_name: 'Luis', email: 'luis@x.co' },
    ]);
    expect(component.rowIssues()).toEqual([]);
    expect(component.validCustomerCount()).toBe(2);
  });
});

describe('diagnoseEmptyCustomerFile (QUI-1049 P1)', () => {
  it('sin columnas clave dice cuáles faltan, qué encabezados reconoció y cuáles no, y un ejemplo', () => {
    const msgs = diagnoseEmptyCustomerFile(['Correo', 'Cliente', 'Teléfono'], {
      0: 'email',
      2: 'phone',
    });
    expect(msgs).toEqual([
      'Faltan las columnas que identifican al cliente: Nombre, Razón Social, Documento (se necesita al menos una).',
      'Encabezados reconocidos: Correo, Teléfono.',
      'Encabezados no reconocidos: Cliente.',
      'Ejemplo de encabezado correcto: Correo | Nombre | Apellido | Documento | Tipo Documento | Teléfono. Descarga la plantilla para ver todas las columnas.',
    ]);
  });

  it('sin ningún encabezado reconocido lo dice explícitamente', () => {
    const msgs = diagnoseEmptyCustomerFile(['Cliente', 'Mail'], {});
    expect(msgs[1]).toBe('Ningún encabezado del archivo coincide con los de la plantilla.');
    expect(msgs[2]).toBe('Encabezados no reconocidos: Cliente, Mail.');
  });

  it('con columnas clave pero sin datos dice que el archivo no tiene filas con datos', () => {
    const msgs = diagnoseEmptyCustomerFile(['Nombre', 'Correo'], { 0: 'first_name', 1: 'email' });
    expect(msgs).toEqual([
      'El archivo no tiene filas con datos: todas las filas debajo del encabezado están vacías.',
      'Completa al menos una de estas columnas en cada cliente: Nombre, Razón Social, Documento.',
    ]);
  });
});

describe('CustomerBulkUploadModalComponent — archivo sin clientes útiles (QUI-1049 P1)', () => {
  let component: CustomerBulkUploadModalComponent;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(async () => {
    const jobs = jasmine.createSpyObj<BulkUploadJobService>('BulkUploadJobService', ['findResumable']);
    jobs.findResumable.and.returnValue(of(null));
    const log = jasmine.createSpyObj<BulkUploadLogService>('BulkUploadLogService', ['fingerprint']);
    log.fingerprint.and.resolveTo(null);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'warning', 'error', 'info']);
    await TestBed.configureTestingModule({
      imports: [CustomerBulkUploadModalComponent],
      providers: [
        { provide: CustomersService, useValue: {} },
        { provide: BulkUploadLogService, useValue: log },
        { provide: BulkUploadJobService, useValue: jobs },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: toast },
      ],
    })
      .overrideComponent(CustomerBulkUploadModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    component = TestBed.createComponent(CustomerBulkUploadModalComponent).componentInstance;
  });

  const load = async (csv: string) => {
    component.processFile(new File([csv], 'clientes.csv', { type: 'text/csv' }));
    for (let i = 0; i < 200 && component.isProcessingFile(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(component.isProcessingFile()).toBeFalse();
  };

  it('columnas incorrectas: el detalle queda en el modal (uploadError), no en el toast genérico', async () => {
    await load('Cliente,Correo\nAna,ana@x.co\n');
    const err = component.uploadError() as string[];
    expect(Array.isArray(err)).toBeTrue();
    expect(err[0]).toContain('Faltan las columnas que identifican al cliente');
    expect(err).toContain('Encabezados reconocidos: Correo.');
    expect(err).toContain('Encabezados no reconocidos: Cliente.');
    expect(toast.warning).not.toHaveBeenCalled();
    expect(component.currentStep()).toBe(0);
    expect(component.parsedData()).toBeNull();
  });

  it('columnas correctas sin filas con datos: mensaje distinto', async () => {
    await load('Nombre,Correo\n');
    const err = component.uploadError() as string[];
    expect(err[0]).toBe('El archivo no tiene filas con datos: todas las filas debajo del encabezado están vacías.');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('un archivo válido sigue avanzando a Verificar sin error', async () => {
    await load('Nombre,Correo\nAna,ana@x.co\n');
    expect(component.uploadError()).toBeNull();
    expect(component.currentStep()).toBe(1);
    expect(component.parsedData()?.length).toBe(1);
  });
});

/** QUI-1273 — una sola advertencia por fila, con todos sus motivos juntos. */
describe('collectCustomerRowWarnings (QUI-1273)', () => {
  const full = { email: 'a@x.co', document_number: '1' };

  it('sin correo ni documento: un solo aviso con los dos datos', () => {
    expect(
      collectCustomerRowWarnings([{ row_number: 2, first_name: 'Juan', last_name: 'Pérez' }]),
    ).toEqual([
      { row_number: 2, name: 'Juan Pérez', message: 'faltan: correo electrónico, número de documento' },
    ]);
  });

  it('un solo dato faltante: el aviso nombra solo ese dato', () => {
    const warnings = collectCustomerRowWarnings([
      { row_number: 2, first_name: 'Ana', document_number: '1' },
      { row_number: 3, first_name: 'Luis', email: 'luis@x.co' },
      { row_number: 4, first_name: 'Eva', email: 'eva@x.co', document_number: '2' },
    ]);
    expect(warnings.map((w) => [w.row_number, w.message])).toEqual([
      [2, 'falta: correo electrónico'],
      [3, 'falta: número de documento'],
    ]);
  });

  it('razón social y ciudad salen en el mismo aviso que los datos faltantes', () => {
    const warnings = collectCustomerRowWarnings([
      { row_number: 2, first_name: 'Ana', person_type: 'juridica', address_line_1: 'Cl 1' },
    ]);
    expect(warnings).toEqual([
      {
        row_number: 2,
        name: 'Ana',
        message:
          'faltan: correo electrónico, número de documento; persona jurídica sin razón social; la dirección no tiene ciudad',
      },
    ]);
  });

  it('sin nombre muestra «Sin nombre», también si solo falla la dirección', () => {
    expect(
      collectCustomerRowWarnings([{ ...full, row_number: 5, address_line_1: 'Cl 1' }]),
    ).toEqual([{ row_number: 5, name: 'Sin nombre', message: 'la dirección no tiene ciudad' }]);
  });

  it('una ubicación adicional del mismo documento no repite el aviso de correo', () => {
    const warnings = collectCustomerRowWarnings([
      { row_number: 2, first_name: 'Ana', document_number: '1', address_line_1: 'Cl 1', city: 'Cali' },
      { row_number: 3, first_name: 'Ana', document_number: '1', address_line_1: 'Cl 2', city: 'Cali' },
    ]);
    expect(warnings.map((w) => w.row_number)).toEqual([2]);
  });
});

describe('CustomerBulkUploadModalComponent — Advertencias en pantalla (QUI-1273)', () => {
  let fixture: ComponentFixture<CustomerBulkUploadModalComponent>;

  beforeEach(async () => {
    const jobs = jasmine.createSpyObj<BulkUploadJobService>('BulkUploadJobService', ['findResumable']);
    jobs.findResumable.and.returnValue(of(null));
    const log = jasmine.createSpyObj<BulkUploadLogService>('BulkUploadLogService', ['fingerprint']);
    log.fingerprint.and.resolveTo(null);
    await TestBed.configureTestingModule({
      imports: [CustomerBulkUploadModalComponent],
      providers: [
        { provide: CustomersService, useValue: {} },
        { provide: BulkUploadLogService, useValue: log },
        { provide: BulkUploadJobService, useValue: jobs },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CustomerBulkUploadModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  const items = (box: string) =>
    Array.from(document.querySelectorAll(`${box} li`)).map((li) => li.textContent!.trim());

  it('una línea por fila; el correo repetido va aparte y las filas con faltantes se pueden cargar', async () => {
    const component = fixture.componentInstance;
    const csv = [
      'Nombre,Apellido,Documento,Correo',
      'Juan,Perez,,',
      'Juan,Perez,,',
      'Ana,Gil,10,ana@x.co',
      'Eva,Paz,20,ANA@x.co',
    ].join('\n');
    component.processFile(new File([csv], 'clientes.csv', { type: 'text/csv' }));
    for (let i = 0; i < 200 && component.isProcessingFile(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    fixture.detectChanges();

    const warnings = items('.bg-yellow-50');
    expect(warnings).toEqual([
      'Fila 2: Juan Perez — faltan: correo electrónico, número de documento',
      'Fila 3: Juan Perez — faltan: correo electrónico, número de documento',
    ]);
    expect(warnings.join(' ')).not.toMatch(/duplicad|repetid/i);
    expect(items('.bg-red-50')).toEqual([
      'Fila 5: Eva Paz — correo "ANA@x.co" repetido en el archivo',
    ]);
    expect(component.parsedData()?.length).toBe(4);
    expect(component.validCustomerCount()).toBe(3);
  });
});
