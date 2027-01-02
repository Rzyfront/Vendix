import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import * as XLSX from 'xlsx';
import * as bcrypt from 'bcryptjs';
import type { Prisma, app_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AuthService } from '../../../auth/auth.service';
import { EmployeesService } from './employees.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { DefaultPanelUIService } from '../../../../common/services/default-panel-ui.service';
import { StaffProvisioningService } from '../../../../common/services/staff-provisioning.service';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import {
  BulkEmployeeUploadDto,
  BulkEmployeeItemDto,
  BulkEmployeeUploadResultDto,
  BulkEmployeeItemResultDto,
  BulkEmployeeAnalysisResultDto,
  BulkEmployeeAnalysisItemDto,
  BulkEmployeeUploadSessionResultDto,
  BulkEmployeeProvisioningReceipt,
  BulkEmployeeDefaultsChanged,
  MAX_BULK_EMPLOYEE_UPLOAD_PAGE,
  UploadEmployeesOptions,
} from './dto/bulk-employee.dto';
import { CreateEmployeeDto } from './dto/create-employee.dto';
import {
  EMPLOYEE_DOCUMENT_SEPARATORS,
  employeeDocumentNumber,
} from './employee-document.util';
import { buildReportBuffer } from '@common/reports/report-builder';
import type { ReportColumn } from '@common/reports/report-column.types';
import { normalizeEmail } from '@common/utils/email.util';
import { UserRole } from '../../../auth/enums/user-role.enum';

/** Start store and app type of a user, for the provisioning receipt. */
interface StaffDefaults {
  main_store_id: number | null;
  app_type: app_type_enum | null;
}

/**
 * What a row created for the access of its user, so a row that fails after
 * that (receipt mode) can withdraw it again. Grows as the row advances.
 */
interface RowAccessWrites {
  userId: number;
  userCreated: boolean;
  storeId: number;
  organizationId: number;
  storeUserCreated: boolean;
  /** `user_roles.id` of the rows the provisioning added. */
  userRoleRowIdsAdded: number[];
  defaultsChanged?: BulkEmployeeDefaultsChanged;
}

@Injectable()
export class EmployeesBulkService {
  private readonly MAX_BATCH_SIZE = 10000;
  private readonly logger = new Logger(EmployeesBulkService.name);

  private readonly HEADER_MAP: Record<string, string> = {
    nombre: 'first_name',
    'first name': 'first_name',
    apellido: 'last_name',
    'last name': 'last_name',
    'tipo documento': 'document_type',
    'document type': 'document_type',
    'número documento': 'document_number',
    'numero documento': 'document_number',
    'document number': 'document_number',
    'fecha contratación': 'hire_date',
    'fecha contratacion': 'hire_date',
    'hire date': 'hire_date',
    'tipo contrato': 'contract_type',
    'contract type': 'contract_type',
    'salario base': 'base_salary',
    'base salary': 'base_salary',
    cargo: 'position',
    position: 'position',
    departamento: 'department',
    department: 'department',
    'frecuencia pago': 'payment_frequency',
    'payment frequency': 'payment_frequency',
    banco: 'bank_name',
    bank: 'bank_name',
    'número cuenta': 'bank_account_number',
    'numero cuenta': 'bank_account_number',
    'account number': 'bank_account_number',
    'tipo cuenta': 'bank_account_type',
    'account type': 'bank_account_type',
    eps: 'health_provider',
    'health provider': 'health_provider',
    'fondo pensión': 'pension_fund',
    'fondo pension': 'pension_fund',
    'pension fund': 'pension_fund',
    'nivel riesgo arl': 'arl_risk_level',
    'arl risk level': 'arl_risk_level',
    'fondo cesantías': 'severance_fund',
    'fondo cesantias': 'severance_fund',
    'severance fund': 'severance_fund',
    'caja compensación': 'compensation_fund',
    'caja compensacion': 'compensation_fund',
    'compensation fund': 'compensation_fund',
    '¿es usuario?': 'is_user',
    'es usuario': 'is_user',
    'is user': 'is_user',
    email: 'email',
    correo: 'email',
    teléfono: 'phone',
    telefono: 'phone',
    phone: 'phone',
  };

  private readonly CONTRACT_TYPE_MAP: Record<string, string> = {
    indefinido: 'indefinite',
    indefinite: 'indefinite',
    'término fijo': 'fixed_term',
    'termino fijo': 'fixed_term',
    fixed_term: 'fixed_term',
    'prestación de servicios': 'service',
    'prestacion de servicios': 'service',
    service: 'service',
    aprendiz: 'apprentice',
    apprentice: 'apprentice',
    'obra o labor': 'obra_labor',
    'obra labor': 'obra_labor',
    obra_labor: 'obra_labor',
  };

  private readonly PAYMENT_FREQUENCY_MAP: Record<string, string> = {
    mensual: 'monthly',
    monthly: 'monthly',
    quincenal: 'biweekly',
    biweekly: 'biweekly',
    semanal: 'weekly',
    weekly: 'weekly',
  };

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly employeesService: EmployeesService,
    private readonly responseService: ResponseService,
    private readonly defaultPanelUIService: DefaultPanelUIService,
    private readonly s3Service: S3Service,
    private readonly staffProvisioning: StaffProvisioningService,
    // Access link of the accounts this upload creates (legacy path) and the
    // reset email of `provisioning: 'invite'` (the importer).
    private readonly authService: AuthService,
  ) {}

  async generateExcelTemplate(): Promise<Buffer> {
    const headers = [
      'Nombre',
      'Apellido',
      'Tipo Documento',
      'Número Documento',
      'Fecha Contratación',
      'Tipo Contrato',
      'Salario Base',
      'Cargo',
      'Departamento',
      'Frecuencia Pago',
      'Banco',
      'Número Cuenta',
      'Tipo Cuenta',
      'EPS',
      'Fondo Pensión',
      'Nivel Riesgo ARL',
      'Fondo Cesantías',
      'Caja Compensación',
      '¿Es Usuario?',
      'Email',
      'Teléfono',
    ];

    const exampleData = [
      {
        Nombre: 'Juan Carlos',
        Apellido: 'Pérez López',
        'Tipo Documento': 'CC',
        'Número Documento': '1020304050',
        'Fecha Contratación': '2024-01-15',
        'Tipo Contrato': 'Indefinido',
        'Salario Base': 2500000,
        Cargo: 'Vendedor',
        Departamento: 'Ventas',
        'Frecuencia Pago': 'Quincenal',
        Banco: 'Bancolombia',
        'Número Cuenta': '12345678901',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Sura',
        'Fondo Pensión': 'Protección',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'Porvenir',
        'Caja Compensación': 'Comfama',
        '¿Es Usuario?': 'No',
        Email: '',
        Teléfono: '3001234567',
      },
      {
        Nombre: 'María Fernanda',
        Apellido: 'García Rodríguez',
        'Tipo Documento': 'CC',
        'Número Documento': '1060708090',
        'Fecha Contratación': '2024-03-01',
        'Tipo Contrato': 'Término Fijo',
        'Salario Base': 3200000,
        Cargo: 'Administradora',
        Departamento: 'Administración',
        'Frecuencia Pago': 'Mensual',
        Banco: 'Davivienda',
        'Número Cuenta': '98765432100',
        'Tipo Cuenta': 'Corriente',
        EPS: 'Nueva EPS',
        'Fondo Pensión': 'Porvenir',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'Protección',
        'Caja Compensación': 'Compensar',
        '¿Es Usuario?': 'Si',
        Email: 'maria.garcia@empresa.com',
        Teléfono: '3109876543',
      },
      {
        Nombre: 'Andrés Felipe',
        Apellido: 'Martínez Ríos',
        'Tipo Documento': 'CC',
        'Número Documento': '1098765432',
        'Fecha Contratación': '2023-06-10',
        'Tipo Contrato': 'Indefinido',
        'Salario Base': 4500000,
        Cargo: 'Contador',
        Departamento: 'Contabilidad',
        'Frecuencia Pago': 'Mensual',
        Banco: 'BBVA',
        'Número Cuenta': '55566677788',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Sanitas',
        'Fondo Pensión': 'Colfondos',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'FNA',
        'Caja Compensación': 'Cafam',
        '¿Es Usuario?': 'Si',
        Email: 'andres.martinez@empresa.com',
        Teléfono: '3204567890',
      },
      {
        Nombre: 'Laura Camila',
        Apellido: 'Hernández Ospina',
        'Tipo Documento': 'CE',
        'Número Documento': 'E-456789',
        'Fecha Contratación': '2025-01-08',
        'Tipo Contrato': 'Prestación de Servicios',
        'Salario Base': 6000000,
        Cargo: 'Diseñadora Gráfica',
        Departamento: 'Marketing',
        'Frecuencia Pago': 'Mensual',
        Banco: 'Nequi',
        'Número Cuenta': '3115551234',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Compensar',
        'Fondo Pensión': 'Protección',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'Porvenir',
        'Caja Compensación': 'Colsubsidio',
        '¿Es Usuario?': 'No',
        Email: '',
        Teléfono: '3115551234',
      },
      {
        Nombre: 'Carlos Eduardo',
        Apellido: 'Ramírez Duarte',
        'Tipo Documento': 'CC',
        'Número Documento': '79856432',
        'Fecha Contratación': '2023-11-20',
        'Tipo Contrato': 'Indefinido',
        'Salario Base': 1423500,
        Cargo: 'Bodeguero',
        Departamento: 'Logística',
        'Frecuencia Pago': 'Quincenal',
        Banco: 'Banco de Bogotá',
        'Número Cuenta': '33344455566',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Famisanar',
        'Fondo Pensión': 'Porvenir',
        'Nivel Riesgo ARL': 3,
        'Fondo Cesantías': 'Colfondos',
        'Caja Compensación': 'Comfenalco',
        '¿Es Usuario?': 'No',
        Email: '',
        Teléfono: '3178889900',
      },
      {
        Nombre: 'Valentina',
        Apellido: 'Torres Mejía',
        'Tipo Documento': 'TI',
        'Número Documento': '1007654321',
        'Fecha Contratación': '2025-02-01',
        'Tipo Contrato': 'Aprendiz',
        'Salario Base': 1300000,
        Cargo: 'Auxiliar Ventas',
        Departamento: 'Ventas',
        'Frecuencia Pago': 'Quincenal',
        Banco: 'Bancolombia',
        'Número Cuenta': '77788899900',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Sura',
        'Fondo Pensión': 'Protección',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'Protección',
        'Caja Compensación': 'Comfama',
        '¿Es Usuario?': 'No',
        Email: '',
        Teléfono: '3229998877',
      },
      {
        Nombre: 'Santiago',
        Apellido: 'Moreno Castillo',
        'Tipo Documento': 'CC',
        'Número Documento': '1045678901',
        'Fecha Contratación': '2024-07-15',
        'Tipo Contrato': 'Indefinido',
        'Salario Base': 2800000,
        Cargo: 'Cajero Principal',
        Departamento: 'Ventas',
        'Frecuencia Pago': 'Semanal',
        Banco: 'Scotiabank Colpatria',
        'Número Cuenta': '11122233344',
        'Tipo Cuenta': 'Corriente',
        EPS: 'Salud Total',
        'Fondo Pensión': 'Old Mutual',
        'Nivel Riesgo ARL': 2,
        'Fondo Cesantías': 'Porvenir',
        'Caja Compensación': 'Cafam',
        '¿Es Usuario?': 'Si',
        Email: 'santiago.moreno@empresa.com',
        Teléfono: '3156667788',
      },
      {
        Nombre: 'Diana Marcela',
        Apellido: 'López Vargas',
        'Tipo Documento': 'CC',
        'Número Documento': '52987654',
        'Fecha Contratación': '2023-03-12',
        'Tipo Contrato': 'Indefinido',
        'Salario Base': 8500000,
        Cargo: 'Gerente General',
        Departamento: 'Dirección',
        'Frecuencia Pago': 'Mensual',
        Banco: 'Itaú',
        'Número Cuenta': '99988877766',
        'Tipo Cuenta': 'Corriente',
        EPS: 'Colsanitas',
        'Fondo Pensión': 'Skandia',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'Colfondos',
        'Caja Compensación': 'Compensar',
        '¿Es Usuario?': 'Si',
        Email: 'diana.lopez@empresa.com',
        Teléfono: '3013214567',
      },
      {
        Nombre: 'Pedro José',
        Apellido: 'Gómez Salazar',
        'Tipo Documento': 'PP',
        'Número Documento': 'AX123456',
        'Fecha Contratación': '2024-09-01',
        'Tipo Contrato': 'Término Fijo',
        'Salario Base': 3800000,
        Cargo: 'Técnico Mantenimiento',
        Departamento: 'Operaciones',
        'Frecuencia Pago': 'Quincenal',
        Banco: 'Banco Popular',
        'Número Cuenta': '44455566677',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Medimás',
        'Fondo Pensión': 'Porvenir',
        'Nivel Riesgo ARL': 4,
        'Fondo Cesantías': 'FNA',
        'Caja Compensación': 'Combarranquilla',
        '¿Es Usuario?': 'No',
        Email: '',
        Teléfono: '3007776655',
      },
      {
        Nombre: 'Natalia Andrea',
        Apellido: 'Restrepo Muñoz',
        'Tipo Documento': 'CC',
        'Número Documento': '1112223334',
        'Fecha Contratación': '2024-11-18',
        'Tipo Contrato': 'Indefinido',
        'Salario Base': 2200000,
        Cargo: 'Asesora Comercial',
        Departamento: 'Ventas',
        'Frecuencia Pago': 'Quincenal',
        Banco: 'Daviplata',
        'Número Cuenta': '3142223344',
        'Tipo Cuenta': 'Ahorros',
        EPS: 'Sura',
        'Fondo Pensión': 'Protección',
        'Nivel Riesgo ARL': 1,
        'Fondo Cesantías': 'Protección',
        'Caja Compensación': 'Comfama',
        '¿Es Usuario?': 'Si',
        Email: 'natalia.restrepo@empresa.com',
        Teléfono: '3142223344',
      },
    ];

    // Cada columna es texto. `key === header` preserva EXACTAMENTE los
    // encabezados (contrato round-trip: parseFile mapea POR HEADER) y reutiliza
    // las filas de ejemplo sin reindexar.
    const columns: ReportColumn[] = headers.map(
      (header): ReportColumn => ({ key: header, header, type: 'text' }),
    );

    return buildReportBuffer({
      sheets: [{ name: 'Plantilla Empleados', columns, rows: exampleData }],
    });
  }

  /**
   * Analiza un archivo Excel/CSV sin procesar los empleados.
   * Retorna un analisis detallado por empleado con status ready/warning/error.
   * Almacena el archivo en S3 temporal para posterior procesamiento.
   */
  async analyzeEmployees(
    fileBuffer: Buffer,
    storeId: number,
    organizationId: number,
  ): Promise<BulkEmployeeAnalysisResultDto> {
    // 1. Parse file
    let employees: any[];
    try {
      employees = this.parseFile(fileBuffer);
    } catch (error) {
      throw new VendixHttpException(ErrorCodes.BULK_PROD_FILE_INVALID);
    }

    if (!employees || employees.length === 0) {
      throw new VendixHttpException(ErrorCodes.BULK_PROD_EMPTY_FILE);
    }

    if (employees.length > this.MAX_BATCH_SIZE) {
      throw new VendixHttpException(ErrorCodes.BULK_PROD_LIMIT_EXCEEDED);
    }

    // 2. Pre-fetch existing employees by document number (org-scoped)
    const unscoped = this.prisma.withoutScope() as any;
    const existingEmployees = await unscoped.employees.findMany({
      where: { organization_id: organizationId },
      select: {
        id: true,
        document_type: true,
        document_number: true,
        first_name: true,
        last_name: true,
        employee_stores: {
          select: { store_id: true, status: true },
        },
      },
    });
    const employeeDocMap = new Map<
      string,
      { id: number; first_name: string; last_name: string; store_ids: number[] }
    >();
    for (const e of existingEmployees) {
      const key = `${e.document_type}-${e.document_number}`;
      const near = this.documentKey(e.document_type, e.document_number);
      const store_ids = e.employee_stores
        .filter((es: any) => es.status === 'active')
        .map((es: any) => es.store_id);
      const known = {
        id: e.id,
        first_name: e.first_name,
        last_name: e.last_name,
        store_ids,
      };
      // Of two alike, the one written like the file, as the upload does.
      employeeDocMap.set(key, known);
      if (!employeeDocMap.has(near)) employeeDocMap.set(near, known);
    }

    // 3. Pre-fetch existing users by document number for user linking warnings
    const existingUsers = await this.prisma.users.findMany({
      where: { organization_id: organizationId },
      select: {
        id: true,
        document_type: true,
        document_number: true,
        email: true,
      },
    });
    const userDocMap = new Map<string, { id: number; email: string | null }>();
    for (const u of existingUsers) {
      if (u.document_type && u.document_number) {
        const key = `${u.document_type}-${u.document_number}`;
        const near = this.documentKey(u.document_type, u.document_number);
        const known = { id: u.id, email: u.email };
        userDocMap.set(key, known);
        if (!userDocMap.has(near)) userDocMap.set(near, known);
      }
    }

    // 4. Track duplicate documents in batch
    const seenDocs = new Map<string, number>(); // docKey -> first row number

    // 5. Analyze each employee
    const analysisItems: BulkEmployeeAnalysisItemDto[] = [];
    let ready = 0;
    let withWarnings = 0;
    let withErrors = 0;

    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      const docType = (emp.document_type || 'CC')
        .toString()
        .trim()
        .toUpperCase();
      const docNumber = (emp.document_number || '').toString().trim();
      const docKey = `${docType}-${docNumber}`;

      const item: BulkEmployeeAnalysisItemDto = {
        row_number: i + 2, // +2 because row 1 is header, data starts at row 2
        name: emp.first_name || '',
        last_name: emp.last_name || '',
        document_type: docType as any,
        document_number: docNumber,
        base_salary: parseFloat(emp.base_salary) || 0,
        position: emp.position || undefined,
        department: emp.department || undefined,
        contract_type: emp.contract_type || '',
        is_user: !!emp.is_user,
        email: emp.email || undefined,
        action: 'create',
        status: 'ready',
        warnings: [],
        errors: [],
      };

      // Validate required fields
      if (!item.name) {
        item.errors.push('Nombre es requerido');
      }
      if (!item.last_name) {
        item.errors.push('Apellido es requerido');
      }
      if (!item.document_number) {
        item.errors.push('Numero de documento es requerido');
      }
      if (!emp.hire_date) {
        item.errors.push('Fecha de contratacion es requerida');
      }
      if (!item.contract_type) {
        item.warnings.push(
          'Tipo de contrato no especificado, se usara "indefinido" por defecto',
        );
      }
      if (item.base_salary <= 0) {
        item.warnings.push('Salario base es 0 o no especificado');
      }

      // Check is_user requires email
      if (item.is_user && !item.email) {
        item.errors.push(
          'Email es requerido cuando el empleado sera usuario del sistema',
        );
      }

      // Check duplicate document in batch
      if (docNumber) {
        const nearKey = this.documentKey(docType, docNumber);
        if (seenDocs.has(nearKey)) {
          item.warnings.push(
            `Documento duplicado en el archivo (primera aparicion en fila ${seenDocs.get(nearKey)})`,
          );
        } else {
          seenDocs.set(nearKey, item.row_number);
        }

        // Check if document exists in organization employees
        const existingEmp =
          employeeDocMap.get(docKey) ?? employeeDocMap.get(nearKey);
        if (existingEmp) {
          if (existingEmp.store_ids.includes(storeId)) {
            item.action = 'update';
            item.warnings.push(
              `Ya existe en esta tienda: ${existingEmp.first_name} ${existingEmp.last_name}. Se actualizarán sus datos.`,
            );
          } else {
            item.action = 'associate';
            item.warnings.push(
              `Existe en otra tienda: ${existingEmp.first_name} ${existingEmp.last_name}. Se vinculará a esta tienda sin modificar sus datos.`,
            );
          }
        }

        // Check if user exists for this document (for is_user warning)
        const existingUser = userDocMap.get(docKey) ?? userDocMap.get(nearKey);
        if (item.is_user && existingUser) {
          item.warnings.push(
            `Se vinculara al usuario existente (${existingUser.email})`,
          );
        }
      }

      // Determine final status
      if (item.errors.length > 0) {
        item.status = 'error';
        withErrors++;
      } else if (item.warnings.length > 0) {
        item.status = 'warning';
        withWarnings++;
      } else {
        item.status = 'ready';
        ready++;
      }

      analysisItems.push(item);
    }

    // 6. Store file in S3 temp
    const sessionId = uuidv4();
    const s3Key = `tmp/bulk-employees/${storeId}/${sessionId}.xlsx`;
    await this.s3Service.uploadFile(
      fileBuffer,
      s3Key,
      'application/octet-stream',
    );

    // 7. Return analysis result
    return {
      session_id: sessionId,
      total_employees: employees.length,
      ready,
      with_warnings: withWarnings,
      with_errors: withErrors,
      employees: analysisItems,
    };
  }

  /**
   * Procesa la carga masiva desde una sesion de analisis previa.
   * Descarga el archivo temporal de S3, lo procesa y limpia.
   */
  async uploadFromSession(
    sessionId: string,
    storeId: number,
    user: any,
    page?: { offset?: number; limit?: number },
    options: { keepSessionFile?: boolean } = {},
  ): Promise<BulkEmployeeUploadResultDto | BulkEmployeeUploadSessionResultDto> {
    const s3Key = `tmp/bulk-employees/${storeId}/${sessionId}.xlsx`;

    let fileBuffer: Buffer;
    try {
      fileBuffer = await this.s3Service.downloadImage(s3Key);
    } catch (error) {
      // Solo «no existe» es sesion vencida (dato); un fallo de S3 es tecnico.
      if (isS3NotFoundError(error)) {
        throw new VendixHttpException(ErrorCodes.BULK_PROD_SESSION_EXPIRED);
      }
      throw error;
    }

    // Modo paginado: el cliente recorre el archivo en paginas de <=100 filas.
    // El S3 temporal se borra solo cuando la ultima pagina termino (done=true);
    // ante una excepcion se conserva para poder reintentar la pagina.
    if (page && (page.offset !== undefined || page.limit !== undefined)) {
      const offset = page.offset ?? 0;
      const limit = Math.min(
        page.limit ?? MAX_BULK_EMPLOYEE_UPLOAD_PAGE,
        MAX_BULK_EMPLOYEE_UPLOAD_PAGE,
      );

      const all = this.parseFile(fileBuffer);
      const total = all.length;
      if (total > this.MAX_BATCH_SIZE) {
        throw new VendixHttpException(ErrorCodes.BULK_PROD_LIMIT_EXCEEDED);
      }
      if (offset >= total) {
        throw new BadRequestException(
          `El offset (${offset}) esta fuera del archivo: contiene ${total} filas de datos`,
        );
      }

      const result = await this.uploadEmployees(
        { employees: all.slice(offset, offset + limit) },
        user,
      );
      const done = offset + limit >= total;
      // `keepSessionFile` (trabajo durable QUI-1009): el trabajo borra el
      // archivo al terminar, para conservarlo si el lote se reintenta a mano.
      if (done && !options.keepSessionFile) {
        try {
          await this.s3Service.deleteFile(s3Key);
        } catch (e) {
          // Silent cleanup failure
        }
      }
      return { ...result, total, offset, limit, done };
    }

    try {
      const employees = this.parseFile(fileBuffer);
      const result = await this.uploadEmployees({ employees }, user);
      return result;
    } finally {
      // Clean up temp file
      try {
        await this.s3Service.deleteFile(s3Key);
      } catch (e) {
        // Silent cleanup failure
      }
    }
  }

  /**
   * Cancela una sesion de analisis y limpia el archivo temporal.
   */
  async cancelSession(sessionId: string, storeId: number): Promise<void> {
    const s3Key = `tmp/bulk-employees/${storeId}/${sessionId}.xlsx`;
    try {
      await this.s3Service.deleteFile(s3Key);
    } catch (e) {
      // File may not exist, silently ignore
    }
  }

  /**
   * Removes abandoned temp files older than the specified TTL.
   * Should be called periodically (e.g., via cron/scheduler).
   * Note: Requires S3 lifecycle rule on `tmp/` prefix for full coverage.
   */
  async cleanupExpiredSessions(_olderThanHours: number = 24): Promise<number> {
    // TODO: Implement with S3 listObjects when available.
    // For now, rely on S3 lifecycle rules configured at infrastructure level
    // to auto-expire objects under tmp/ prefix after 24 hours.
    return 0;
  }

  parseFile(buffer: Buffer): BulkEmployeeItemDto[] {
    try {
      const workbook = XLSX.read(buffer, { type: 'buffer' });
      const sheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[sheetName];

      const jsonData = XLSX.utils.sheet_to_json(worksheet, { header: 1 });

      if (jsonData.length < 2) {
        throw new VendixHttpException(
          ErrorCodes.PAYROLL_BULK_002,
          'El archivo debe contener al menos una fila de encabezados y una fila de datos',
        );
      }

      const rawHeaders = jsonData[0] as string[];
      const headerMap: Record<number, string> = {};

      rawHeaders.forEach((h, index) => {
        if (!h) return;
        const normalized = h.toString().trim().toLowerCase();
        const dtoKey = this.HEADER_MAP[normalized];
        if (dtoKey) {
          headerMap[index] = dtoKey;
        }
      });

      const employees: any[] = [];

      for (let i = 1; i < jsonData.length; i++) {
        const row = jsonData[i] as any[];
        if (!row || row.length === 0) continue;

        const employee: Record<string, any> = {};
        let hasData = false;

        row.forEach((cellValue, index) => {
          const key = headerMap[index];
          if (key) {
            const val =
              cellValue === undefined || cellValue === null ? '' : cellValue;

            if (['base_salary', 'arl_risk_level'].includes(key)) {
              const num = parseFloat(val);
              employee[key] = isNaN(num) ? 0 : num;
            } else if (key === 'is_user') {
              if (typeof val === 'boolean') {
                employee[key] = val;
              } else {
                const strVal = String(val).trim().toLowerCase();
                employee[key] =
                  strVal === 'si' ||
                  strVal === 'yes' ||
                  strVal === 'true' ||
                  strVal === '1';
              }
            } else {
              employee[key] = typeof val === 'string' ? val.trim() : val;
            }

            if (val !== '') hasData = true;
          }
        });

        if (hasData && employee['first_name'] && employee['document_number']) {
          employees.push(employee);
        }
      }

      return employees;
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_BULK_002,
        'Error al procesar el archivo: ' + error.message,
      );
    }
  }

  async uploadEmployees(
    dto: BulkEmployeeUploadDto,
    user: any,
    options: UploadEmployeesOptions = {},
  ): Promise<BulkEmployeeUploadResultDto> {
    const { employees } = dto;
    const invite = options.provisioning === 'invite';
    // Organization slug per upload, so `invite` reads it once, not per row.
    const orgSlugs = new Map<number, string | undefined>();

    if (employees.length > this.MAX_BATCH_SIZE) {
      throw new VendixHttpException(
        ErrorCodes.PAYROLL_BULK_001,
        `Batch size ${employees.length} exceeds max ${this.MAX_BATCH_SIZE}`,
      );
    }

    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const organizationId = context?.organization_id;

    if (!storeId || !organizationId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // Detect duplicates within batch
    const docKeys = new Set<string>();
    const duplicatesInBatch = new Set<string>();
    for (const emp of employees) {
      const key = this.documentKey(emp.document_type, emp.document_number);
      if (docKeys.has(key)) {
        duplicatesInBatch.add(key);
      }
      docKeys.add(key);
    }

    const results: BulkEmployeeItemResultDto[] = [];
    let successful = 0;
    let failed = 0;
    let updated = 0;
    let associated = 0;
    let users_created = 0;
    let users_linked = 0;

    for (const empData of employees) {
      // Receipt mode only: what this row wrote for the access, withdrawn again
      // if the row fails afterwards (the importer's undo only sees rows that
      // succeed, so a failed row must not leave access behind).
      let accessWrites: RowAccessWrites | null = null;
      // Outcome of the access link of an account created by this row.
      let accessLinkNote = '';
      try {
        // Normalize contract type
        const rawContract = (empData.contract_type || '')
          .toString()
          .trim()
          .toLowerCase();
        const normalizedContract =
          this.CONTRACT_TYPE_MAP[rawContract] || 'indefinite';

        // Normalize payment frequency
        const rawFrequency = (empData.payment_frequency || '')
          .toString()
          .trim()
          .toLowerCase();
        const normalizedFrequency =
          this.PAYMENT_FREQUENCY_MAP[rawFrequency] || 'monthly';

        // Normalize document type
        const docType = (empData.document_type || 'CC')
          .toString()
          .trim()
          .toUpperCase();
        const docNumber = empData.document_number.toString().trim();

        // Check for batch duplicate
        const docKey = this.documentKey(docType, docNumber);
        if (duplicatesInBatch.has(docKey)) {
          const firstOccurrenceIndex = employees.findIndex(
            (e) =>
              this.documentKey(e.document_type, e.document_number) === docKey,
          );
          const currentIndex = employees.indexOf(empData);
          if (currentIndex !== firstOccurrenceIndex) {
            throw new VendixHttpException(
              ErrorCodes.PAYROLL_BULK_003,
              `Documento ${docType} ${docNumber} duplicado en el archivo`,
            );
          }
        }

        // Validate required fields
        if (!empData.first_name || !empData.last_name) {
          throw new VendixHttpException(
            ErrorCodes.PAYROLL_BULK_002,
            'Nombre y apellido son requeridos',
          );
        }
        if (!empData.hire_date) {
          throw new VendixHttpException(
            ErrorCodes.PAYROLL_BULK_002,
            'Fecha de contratación es requerida',
          );
        }
        if (empData.base_salary === undefined || empData.base_salary < 0) {
          throw new VendixHttpException(
            ErrorCodes.PAYROLL_BULK_002,
            'Salario base debe ser mayor o igual a 0',
          );
        }
        if (
          empData.arl_risk_level !== undefined &&
          (empData.arl_risk_level < 1 || empData.arl_risk_level > 5)
        ) {
          throw new VendixHttpException(
            ErrorCodes.PAYROLL_BULK_002,
            'Nivel de riesgo ARL debe estar entre 1 y 5',
          );
        }

        // Check if employee already exists (org-scoped) to determine if user handling should run
        const unscopedUpload = this.prisma.withoutScope() as any;
        const savedNumber = await this.savedDocumentNumber(
          organizationId,
          docType,
          docNumber,
        );
        const isNewEmployee = savedNumber === null;

        // Handle user linking/creation (only for new employees)
        let userId: number | undefined;
        let userCreated = false;
        let userLinked = false;
        // Provisioning receipt (§9.1 regla 3): read-only, never changes writes.
        let storeUserCreated = false;
        let roleIdsAdded: number[] = [];
        let defaultsChanged: BulkEmployeeDefaultsChanged | undefined;
        let userEmail: string | null = null;
        let newAccount: {
          id: number;
          email: string;
          first_name: string;
        } | null = null;

        if (isNewEmployee && empData.is_user) {
          if (!empData.email) {
            throw new VendixHttpException(
              ErrorCodes.PAYROLL_BULK_004,
              `Email requerido para ${empData.first_name} ${empData.last_name}`,
            );
          }

          // Search for existing user by document (normalized for dots/spaces)
          const existingUser = await this.findUserByDocument(
            organizationId,
            docType,
            docNumber,
          );

          // A1 (hard check): a staff/owner account must have a globally-unique
          // email. For an EXISTING user (matched by document) we exclude its own
          // id so it does not collide with itself; a NEW user (existingUser ==
          // null) requires the email to be entirely free. Any ORG_USER_002 here
          // is captured per-row by the surrounding try/catch as a failed row.
          await this.staffProvisioning.assertEmailAvailableForStaff(
            empData.email,
            { excludeUserId: existingUser?.id },
          );

          if (existingUser) {
            // Check user isn't already linked to another employee
            const linkedEmployee = await unscopedUpload.employees.findFirst({
              where: {
                organization_id: organizationId,
                user_id: existingUser.id,
              },
            });

            if (linkedEmployee) {
              throw new VendixHttpException(
                ErrorCodes.PAYROLL_BULK_005,
                `Usuario ${docType} ${docNumber} ya vinculado a empleado ${linkedEmployee.employee_code}`,
              );
            }

            userId = existingUser.id;
            userEmail = existingUser.email ?? null;
            userLinked = true;
          } else {
            // Create new user: a random password nobody sees (only its hash is
            // stored); the person sets their own with the link. `invite` (§11)
            // sends it once the whole row is written; the legacy path sends
            // the access link before writing the employee.
            const hashedPassword = await bcrypt.hash(
              randomBytes(32).toString('hex'),
              10,
            );
            let username = `${empData.first_name.toLowerCase().replace(/\s+/g, '')}.${empData.last_name.toLowerCase().replace(/\s+/g, '')}`;

            // Check if username already exists in the organization
            const existingUsername = await this.prisma.users.findFirst({
              where: {
                username,
                organization_id: organizationId,
              },
              select: { id: true },
            });

            if (existingUsername) {
              let suffix = 2;
              let candidateUsername = `${username}${suffix}`;
              while (
                await this.prisma.users.findFirst({
                  where: {
                    username: candidateUsername,
                    organization_id: organizationId,
                  },
                  select: { id: true },
                })
              ) {
                suffix++;
                candidateUsername = `${username}${suffix}`;
              }
              username = candidateUsername;
            }

            const newUser = await this.prisma.users.create({
              data: {
                first_name: empData.first_name.trim(),
                last_name: empData.last_name.trim(),
                email: normalizeEmail(empData.email),
                username,
                password: hashedPassword,
                organization_id: organizationId,
                document_type: docType as any,
                document_number: docNumber,
                phone: empData.phone || null,
                state: invite ? 'pending_verification' : 'active',
                updated_at: new Date(),
              },
            });

            userId = newUser.id;
            userEmail = newUser.email ?? null;
            userCreated = true;
            if (options.receipt) {
              accessWrites = {
                userId: newUser.id,
                userCreated: true,
                storeId,
                organizationId,
                storeUserCreated: false,
                userRoleRowIdsAdded: [],
              };
            }
            // `invite` sends its own email after the row (sendAccessInvitation).
            if (!invite) {
              newAccount = {
                id: newUser.id,
                email: normalizeEmail(empData.email),
                first_name: empData.first_name.trim(),
              };
            }
          }

          // Unified staff-membership provisioning (store_users + role +
          // user_settings with default panel_ui + main_store_id) for BOTH new
          // and existing users. Centralizes CD7 — the bulk path previously
          // created neither the role nor main_store_id.
          if (userId) {
            const uid = userId;

            // For an EXISTING high-privilege account (owner/admin/super_admin)
            // do NOT degrade its app_type and only set main_store_id if empty.
            let highPrivilege = false;
            if (userLinked) {
              const roleRows = await unscopedUpload.user_roles.findMany({
                where: { user_id: uid },
                select: { roles: { select: { name: true } } },
              });
              const roleNames: string[] = roleRows
                .map((r: any) => r.roles?.name)
                .filter(Boolean);
              highPrivilege =
                StaffProvisioningService.hasHighPrivilege(roleNames);
              // Receipt mode: a customer account fails here, before any write,
              // with the same error `createOrAssociate` would raise after the
              // provisioning (which would have changed its access first).
              if (options.receipt && roleNames.includes(UserRole.CUSTOMER)) {
                throw new VendixHttpException(ErrorCodes.PAYROLL_VALIDATE_002);
              }
            }

            type ProvisionedNow = Pick<
              RowAccessWrites,
              'storeUserCreated' | 'userRoleRowIdsAdded' | 'defaultsChanged'
            >;
            // `as`: it is assigned inside the transaction callback, which TS
            // does not follow (it would narrow it to `null` below).
            let provisionedNow = null as ProvisionedNow | null;
            await this.prisma.withoutScope().$transaction(async (tx) => {
              // Receipt mode: lock the user row first, so another provisioning
              // of the same user (which also writes `users`) cannot commit
              // between the reads before and after and be credited to this row.
              if (options.receipt) {
                await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${uid} FOR UPDATE`;
              }
              // A user the row creates is deactivated whole by undo; only an
              // existing user needs its start store and app type back.
              const accessBefore = options.receipt
                ? await this.readStaffAccess(tx, uid, storeId, !userCreated)
                : null;
              if (highPrivilege) {
                await this.staffProvisioning.provisionStaffMembership(tx, {
                  userId: uid,
                  storeId,
                  organizationId,
                  setAppType: false,
                  setMainStore: 'if-empty',
                });
              } else {
                await this.staffProvisioning.provisionStaffMembership(tx, {
                  userId: uid,
                  storeId,
                  organizationId,
                  roleName: 'employee',
                  appType: 'STORE_ADMIN',
                  setMainStore: true,
                });
              }
              if (accessBefore) {
                const accessAfter = await this.readStaffAccess(
                  tx,
                  uid,
                  storeId,
                  !userCreated,
                );
                defaultsChanged = this.defaultsChanged(
                  accessBefore.defaults,
                  accessAfter.defaults,
                );
                storeUserCreated =
                  !accessBefore.storeUser && accessAfter.storeUser;
                const addedRows = accessAfter.userRoles.filter(
                  (r) => !accessBefore.userRoleIds.has(r.id),
                );
                roleIdsAdded = addedRows.map((r) => r.role_id);
                // Set only once the transaction commits (below).
                provisionedNow = {
                  storeUserCreated,
                  userRoleRowIdsAdded: addedRows.map((r) => r.id),
                  defaultsChanged,
                };
              }
            });
            if (options.receipt && provisionedNow) {
              accessWrites = {
                ...(accessWrites ?? {
                  userId: uid,
                  userCreated: false,
                  storeId,
                  organizationId,
                }),
                ...provisionedNow,
              };
            }
          }

          // Before the employee is written: if that step fails, a retry links
          // the account as an existing one and would never send the link.
          if (newAccount) {
            const sent = await this.authService.sendAccessLink({
              ...newAccount,
              organization_id: organizationId,
              store_id: storeId,
            });
            accessLinkNote = sent
              ? `. Se envió a ${newAccount.email} el enlace para crear su contraseña`
              : `. No se pudo enviar a ${newAccount.email} el enlace para crear su contraseña: puede pedirlo en «¿Olvidaste tu contraseña?» al iniciar sesión`;
          }
        }

        // Create/update/associate employee using EmployeesService
        const createDto: CreateEmployeeDto = {
          first_name: empData.first_name.trim(),
          last_name: empData.last_name.trim(),
          document_type: docType as any,
          // As it is kept: that is how the employee is found.
          document_number: savedNumber ?? docNumber,
          hire_date: empData.hire_date,
          contract_type:
            normalizedContract as CreateEmployeeDto['contract_type'],
          base_salary: Number(empData.base_salary),
          position: empData.position?.trim() || undefined,
          department: empData.department?.trim() || undefined,
          payment_frequency:
            normalizedFrequency as CreateEmployeeDto['payment_frequency'],
          bank_name: empData.bank_name?.trim() || undefined,
          bank_account_number: empData.bank_account_number?.trim() || undefined,
          bank_account_type: empData.bank_account_type?.trim() || undefined,
          health_provider: empData.health_provider?.trim() || undefined,
          pension_fund: empData.pension_fund?.trim() || undefined,
          arl_risk_level: empData.arl_risk_level || 1,
          severance_fund: empData.severance_fund?.trim() || undefined,
          compensation_fund: empData.compensation_fund?.trim() || undefined,
          user_id: userId,
        };

        const result = await this.employeesService.createOrAssociate(createDto);
        const employee = result.employee;
        const action = result.action;

        // The reset email goes once the whole row is written, so a row that
        // fails never sends one. A failed request does not fail the row: the
        // user and the employee already exist, and the access stays
        // `pending_verification` (no session) until the person asks again.
        const invitationRequested =
          invite && userCreated && userId
            ? await this.sendAccessInvitation(
                userId,
                normalizeEmail(empData.email as string),
                organizationId,
                orgSlugs,
              )
            : undefined;

        if (userCreated) users_created++;
        if (userLinked) users_linked++;
        if (action === 'created') successful++;
        if (action === 'updated') {
          successful++;
          updated++;
        }
        if (action === 'associated') {
          successful++;
          associated++;
        }

        results.push({
          employee,
          status: 'success',
          action: action,
          message:
            action === 'created'
              ? userCreated
                ? `Empleado creado y usuario del sistema generado${accessLinkNote}`
                : userLinked
                  ? 'Empleado creado y vinculado a usuario existente'
                  : 'Empleado creado exitosamente'
              : action === 'updated'
                ? 'Datos del empleado actualizados'
                : 'Empleado vinculado a esta tienda',
          user_created: userCreated,
          user_linked: userLinked,
          ...(options.receipt
            ? {
                receipt: {
                  employee_id: employee.id,
                  user_id: userId ?? null,
                  user_email: userId != null ? userEmail : null,
                  user_created: userCreated,
                  store_user_created: storeUserCreated,
                  role_ids_added: roleIdsAdded,
                  ...(defaultsChanged
                    ? { defaults_changed: defaultsChanged }
                    : {}),
                } satisfies BulkEmployeeProvisioningReceipt,
              }
            : {}),
          ...(invitationRequested !== undefined
            ? { invitation_requested: invitationRequested }
            : {}),
        });
      } catch (error) {
        failed++;
        const accessWithdrawn = accessWrites
          ? await this.withdrawFailedRowAccess(accessWrites)
          : undefined;

        let safeMessage =
          'Error al procesar el empleado. Verifique los datos e intente de nuevo.';

        if (error?.code === 'P2002') {
          const target = error.meta?.target as string[] | undefined;
          const field = target?.[0] ?? '';
          if (field.includes('username')) {
            safeMessage =
              'Ya existe un usuario con ese nombre de usuario en la organizacion.';
          } else if (field.includes('email')) {
            safeMessage =
              'Ya existe un usuario con ese correo electronico en la organizacion.';
          } else {
            safeMessage = `Ya existe un registro con el campo duplicado: ${field}`;
          }
        } else if (error instanceof VendixHttpException) {
          safeMessage = error.message;
        }

        results.push({
          employee: null,
          status: 'error',
          message: accessLinkNote
            ? `${safeMessage.replace(/\.$/, '')}${accessLinkNote}`
            : safeMessage,
          error: error.constructor.name,
          ...(accessWithdrawn !== undefined
            ? { access_withdrawn: accessWithdrawn }
            : {}),
        });
      }
    }

    return {
      success: failed === 0,
      total_processed: employees.length,
      successful,
      failed,
      updated,
      associated,
      users_created,
      users_linked,
      results,
    };
  }

  /**
   * Receipt mode: withdraws what a failed row wrote for the access of its
   * user, so the row leaves nothing the importer's undo could not see. Undoes
   * exactly the row's own writes, in one transaction and with the tenant
   * explicit: the `user_roles` rows it added (by id), its `store_users` row,
   * the start store / app type it overwrote (compare-and-set, as undo does)
   * and, when the row created the user, that user itself (its
   * `user_settings` go with it, `onDelete: Cascade`). Access the user already
   * had is never touched. Never throws: `false` when withdrawing failed (ids
   * logged; the row still reports its own error).
   */
  private async withdrawFailedRowAccess(
    writes: RowAccessWrites,
  ): Promise<boolean> {
    const { userId, storeId, organizationId } = writes;
    const ownedByOrg = { organization_id: organizationId };
    try {
      await this.prisma.withoutScope().$transaction(async (tx) => {
        // A user the row created holds only what the row gave it.
        const roleRows = writes.userCreated
          ? { user_id: userId, users: ownedByOrg }
          : {
              id: { in: writes.userRoleRowIdsAdded },
              user_id: userId,
              users: ownedByOrg,
            };
        if (writes.userCreated || writes.userRoleRowIdsAdded.length > 0) {
          await tx.user_roles.deleteMany({ where: roleRows });
        }
        if (writes.userCreated || writes.storeUserCreated) {
          await tx.store_users.deleteMany({
            where: writes.userCreated
              ? { user_id: userId, user: ownedByOrg }
              : { store_id: storeId, user_id: userId, user: ownedByOrg },
          });
        }
        const defaults = writes.userCreated ? undefined : writes.defaultsChanged;
        if (defaults?.main_store_id) {
          await tx.users.updateMany({
            where: {
              id: userId,
              ...ownedByOrg,
              main_store_id: defaults.main_store_id.after,
            },
            data: { main_store_id: defaults.main_store_id.before },
          });
        }
        if (defaults?.app_type) {
          await tx.user_settings.updateMany({
            where: {
              user_id: userId,
              app_type: defaults.app_type.after,
              user: ownedByOrg,
            },
            data: { app_type: defaults.app_type.before },
          });
        }
      });
    } catch (error) {
      this.logger.error(
        `failed row: could not withdraw the access it created (user ${userId}, store ${storeId}): ${(error as Error)?.message ?? String(error)}`,
      );
      return false;
    }
    if (!writes.userCreated) return true;
    // The user the row created a moment ago was never announced (the
    // invitation only goes once the row succeeds), so it goes whole
    // (`user_settings` cascade). If something already references it, it
    // stays `inactive` instead: no session and no password recovery.
    try {
      await this.prisma.withoutScope().users.deleteMany({
        where: { id: userId, ...ownedByOrg },
      });
      return true;
    } catch (deleteError) {
      try {
        await this.prisma.withoutScope().users.updateMany({
          where: { id: userId, ...ownedByOrg },
          data: { state: 'inactive', updated_at: new Date() },
        });
        return true;
      } catch (error) {
        this.logger.error(
          `failed row: could not remove the user it created (user ${userId}): ${(error as Error)?.message ?? String(error)}`,
        );
        return false;
      }
    }
  }

  /**
   * Requests the password reset email of `AuthService.forgotPassword` for a
   * user the row created with `provisioning: 'invite'`. The organization slug
   * goes as the V-link, so the recovery resolves exactly this organization's
   * account (the staff email is globally unique, `assertEmailAvailableForStaff`).
   * Never throws: `false` when the request could not be made. Logs ids only.
   */
  private async sendAccessInvitation(
    userId: number,
    email: string,
    organizationId: number,
    orgSlugs: Map<number, string | undefined>,
  ): Promise<boolean> {
    try {
      if (!orgSlugs.has(organizationId)) {
        const organization = await this.prisma
          .withoutScope()
          .organizations.findUnique({
            where: { id: organizationId },
            select: { slug: true },
          });
        orgSlugs.set(organizationId, organization?.slug ?? undefined);
      }
      const slug = orgSlugs.get(organizationId);
      await this.authService.forgotPassword(email, slug);
      return true;
    } catch (error) {
      this.logger.warn(
        `invite of user ${userId}: reset email request failed: ${(error as Error)?.message ?? String(error)}`,
      );
      return false;
    }
  }

  /**
   * Store membership and roles of `userId` (and, for an existing user, its
   * start store and app type), read inside the provisioning transaction
   * before and after it to build the receipt. Read-only.
   */
  private async readStaffAccess(
    tx: Prisma.TransactionClient,
    userId: number,
    storeId: number,
    withDefaults: boolean,
  ): Promise<{
    storeUser: boolean;
    userRoleIds: Set<number>;
    userRoles: { id: number; role_id: number }[];
    defaults: StaffDefaults | null;
  }> {
    const storeUser = await tx.store_users.findUnique({
      where: { store_id_user_id: { store_id: storeId, user_id: userId } },
      select: { id: true },
    });
    const rows = await tx.user_roles.findMany({
      where: { user_id: userId },
      select: { id: true, role_id: true },
    });
    const userRoles = rows
      .filter((r): r is { id: number; role_id: number } => r.role_id !== null)
      .map((r) => ({ id: r.id, role_id: r.role_id }));
    let defaults: StaffDefaults | null = null;
    if (withDefaults) {
      const user = await tx.users.findUnique({
        where: { id: userId },
        select: { main_store_id: true },
      });
      const settings = await tx.user_settings.findUnique({
        where: { user_id: userId },
        select: { app_type: true },
      });
      defaults = {
        main_store_id: user?.main_store_id ?? null,
        app_type: settings?.app_type ?? null,
      };
    }
    return {
      storeUser: storeUser !== null,
      userRoleIds: new Set(rows.map((r) => r.id)),
      userRoles,
      defaults,
    };
  }

  /**
   * What the provisioning overwrote on an existing user. A missing
   * `user_settings` row before is not recorded: there was no app type to
   * give back (the created row holds the schema default).
   */
  private defaultsChanged(
    before: StaffDefaults | null,
    after: StaffDefaults | null,
  ): BulkEmployeeDefaultsChanged | undefined {
    if (!before || !after) return undefined;
    const changed: BulkEmployeeDefaultsChanged = {};
    if (before.main_store_id !== after.main_store_id) {
      changed.main_store_id = {
        before: before.main_store_id,
        after: after.main_store_id,
      };
    }
    if (
      before.app_type !== null &&
      after.app_type !== null &&
      before.app_type !== after.app_type
    ) {
      changed.app_type = { before: before.app_type, after: after.app_type };
    }
    return Object.keys(changed).length > 0 ? changed : undefined;
  }

  /** «1.234.567» and «1234567» are one document. */
  private documentKey(type: unknown, number: unknown): string {
    return `${String(type || 'CC')
      .trim()
      .toUpperCase()}-${employeeDocumentNumber(number)}`;
  }

  /**
   * How the employee of the organization with that document has it written
   * (the form keeps its points), or `null` when there is none: taking it for a
   * new one would pay that person twice.
   */
  private async savedDocumentNumber(
    organizationId: number,
    docType: string,
    docNumber: string,
  ): Promise<string | null> {
    const unscoped = this.prisma.withoutScope();
    const same = await unscoped.employees.findFirst({
      where: {
        organization_id: organizationId,
        document_type: docType as any,
        document_number: docNumber,
      },
      select: { document_number: true },
    });
    if (same) return docNumber;
    const [near] = await unscoped.$queryRaw<{ document_number: string }[]>`
      SELECT e."document_number" FROM "employees" e
      WHERE e."organization_id" = ${organizationId}
        AND e."document_type"::text = ${docType}
        AND regexp_replace(lower(e."document_number"), ${EMPLOYEE_DOCUMENT_SEPARATORS}, '', 'g') = ${employeeDocumentNumber(docNumber)}
      ORDER BY e."id" LIMIT 1`;
    return near?.document_number ?? null;
  }

  /** Finds a user by document ignoring dots/spaces in `document_number` (same rule as `savedDocumentNumber`). */
  private async findUserByDocument(
    organizationId: number,
    docType: string,
    docNumber: string,
  ) {
    const exact = await this.prisma.users.findFirst({
      where: {
        organization_id: organizationId,
        document_type: docType as any,
        document_number: docNumber,
      },
    });
    if (exact) return exact;
    const normalized = employeeDocumentNumber(docNumber);
    if (!normalized) return null;
    const [near] = await this.prisma.withoutScope().$queryRaw<{ id: number }[]>`
      SELECT u."id" FROM "users" u
      WHERE u."organization_id" = ${organizationId}
        AND upper(coalesce(u."document_type"::text, '')) = ${docType}
        AND regexp_replace(lower(coalesce(u."document_number", '')), ${EMPLOYEE_DOCUMENT_SEPARATORS}, '', 'g') = ${normalized}
      ORDER BY u."id" LIMIT 1`;
    if (!near?.id) return null;
    return this.prisma.users.findFirst({
      where: { id: near.id, organization_id: organizationId },
    });
  }

  validateBulkEmployees(employees: BulkEmployeeItemDto[]): {
    isValid: boolean;
    errors: string[];
    validEmployees: BulkEmployeeItemDto[];
  } {
    const errors: string[] = [];
    const validEmployees: BulkEmployeeItemDto[] = [];

    const docKeys = new Set<string>();
    const duplicates = new Set<string>();

    for (const emp of employees) {
      const key = this.documentKey(emp.document_type, emp.document_number);
      if (docKeys.has(key)) duplicates.add(key);
      else docKeys.add(key);
    }

    if (duplicates.size > 0) {
      errors.push(
        `Documentos duplicados en el archivo: ${Array.from(duplicates).join(', ')}`,
      );
    }

    for (const [index, emp] of employees.entries()) {
      if (!emp.first_name || !emp.document_number) {
        errors.push(
          `Fila ${index + 1}: Faltan datos obligatorios (Nombre o Número Documento)`,
        );
        continue;
      }
      validEmployees.push(emp);
    }

    return {
      isValid: errors.length === 0,
      errors,
      validEmployees,
    };
  }
}
