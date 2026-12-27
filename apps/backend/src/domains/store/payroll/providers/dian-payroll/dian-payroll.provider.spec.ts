import { RequestContextService } from '../../../../../common/context/request-context.service';
import { DianPayrollProvider } from './dian-payroll.provider';

/**
 * The ERP run (`sendPayroll`) and the public API (`sendLiquidatedDocument`)
 * share `signAndSend`: same XML builder, same SendNominaSync, same audit log.
 * No certificate and a `test` configuration: the XML goes unsigned, so the
 * real builder output can be read back.
 */
describe('DianPayrollProvider', () => {
  const config = {
    id: 9,
    organization_id: 1,
    store_id: 1,
    accounting_entity_id: 100,
    nit: '900123456',
    nit_dv: '7',
    software_id: 'sw-1',
    software_pin_encrypted: 'enc-pin',
    certificate_s3_key: null,
    certificate_password_encrypted: null,
    certificate_kms_key_id: null,
    certificate_expiry: null,
    environment: 'test',
    enablement_status: 'testing',
    test_set_id: null,
    operation_mode: 'own_software',
  };
  const entity = {
    id: 100,
    organization_id: 1,
    fiscal_scope: 'ORGANIZATION',
    legal_name: 'Comercio Uno SAS',
    name: 'Comercio Uno',
    organization: {
      legal_name: 'Comercio Uno SAS',
      name: 'Comercio Uno',
      email: 'org@example.com',
      phone: '3000000000',
      document_type: 'NIT',
      person_type: 'juridica',
      addresses: [
        {
          address_line1: 'Calle 1 # 2-3',
          city: 'Bogotá',
          state_province: 'Bogotá D.C.',
          municipality_code: '11001',
          postal_code: '110111',
          phone_number: '3000000000',
        },
      ],
      organization_settings: { settings: {} },
    },
    store: null,
  };

  /** The DIAN does not know the document. */
  const NOT_FOUND = {
    success: false,
    status_code: '66',
    has_dian_verdict: true,
    status_message: 'TrackId no existe en los registros de la DIAN.',
    raw_response: '',
  };

  let provider: DianPayrollProvider;
  let soap: { sendNominaSync: jest.Mock; getStatus: jest.Mock };
  let auditUpdate: jest.Mock;
  let auditCreate: jest.Mock;
  let auditFind: jest.Mock;

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 1 } as any);
    auditCreate = jest.fn(async () => ({ id: 70 }));
    auditUpdate = jest.fn(async () => ({}));
    auditFind = jest.fn(async () => []);
    const prisma: any = {
      dian_configurations: { findFirst: jest.fn(async () => config) },
      dian_audit_logs: { create: auditCreate, update: auditUpdate, findMany: auditFind },
      withoutScope: () => ({
        accounting_entities: { findFirst: jest.fn(async () => entity) },
      }),
    };
    soap = {
      sendNominaSync: jest.fn(async () => ({
        success: true,
        status_code: '00',
        status_message: 'Procesado Correctamente.',
        raw_response: '<ok/>',
      })),
      getStatus: jest.fn(async () => NOT_FOUND),
    };
    provider = new DianPayrollProvider(
      prisma,
      { decrypt: jest.fn(() => 'pin') } as any,
      { downloadImage: jest.fn() } as any,
      soap as any,
      { sign: jest.fn(), buildWsCredentials: jest.fn() } as any,
      { resolveAccountingEntityForFiscal: jest.fn(async () => ({ id: 100 })) } as any,
      { resolveOwnSoftwareConfig: jest.fn(async () => undefined) } as any,
      { upgradeInPlace: jest.fn(async () => undefined) } as any,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('ERP run: numbers with NE + its payroll item and tells it back for a later adjustment', async () => {
    const r = await provider.sendPayroll({
      payroll_run_id: 5,
      payroll_number: 'NOM-2026-0001',
      period_start: new Date('2026-11-01T12:00:00Z'),
      period_end: new Date('2026-11-30T12:00:00Z'),
      items: [
        {
          payroll_item_id: 301,
          employee_id: 1,
          employee_code: 'E1',
          document_type: 'CC',
          document_number: '123456',
          first_name: 'Ana',
          last_name: 'Ruiz',
          base_salary: 1423500,
          worked_days: 30,
          earnings: { worked_salary: 1423500, hire_date: '2025-01-01' },
          deductions: { health: 56940, pension: 56940 },
          employer_costs: {},
          net_pay: 1309620,
        },
      ],
    });
    expect(r.success).toBe(true);
    expect(soap.sendNominaSync).toHaveBeenCalledWith(
      expect.any(String),
      'test',
      undefined,
    );
    expect(r.raw_response?.results[0]).toMatchObject({
      document_number: 'NEVS301',
      generation_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        dian_configuration_id: 9,
        action: 'send_payroll',
        document_type: 'nomina_individual',
        document_number: 'NEVS301',
        // Saved before sending: a lost answer does not lose the CUNE.
        status: 'pending',
        cufe: r.cune,
      }),
    });
    expect(auditUpdate).toHaveBeenCalledWith({
      where: { id: 70 },
      data: expect.objectContaining({ status: 'success' }),
    });
  });

  it('M2: an advance goes to the DIAN as a deduction, and a different net pay is not sent', async () => {
    const item = {
      payroll_item_id: 302,
      employee_id: 1,
      employee_code: 'E1',
      document_type: 'CC',
      document_number: '123456',
      first_name: 'Ana',
      last_name: 'Ruiz',
      hire_date: '2025-01-01',
      base_salary: 2000000,
      worked_days: 30,
      earnings: {},
      deductions: { health: 80000, pension: 80000, advance_deduction: 100000 },
      employer_costs: {},
      net_pay: 1740000,
    };
    const run = {
      payroll_run_id: 5,
      payroll_number: 'NOM-2026-0001',
      period_start: new Date('2026-11-01T00:00:00Z'),
      period_end: new Date('2026-11-30T00:00:00Z'),
    };
    const on_result = jest.fn(async () => undefined);
    const ok = await provider.sendPayroll({ ...run, items: [item], on_result });
    expect(ok.xml_document).toContain('<Anticipo>100000.00</Anticipo>');
    expect(ok.xml_document).toContain('<DeduccionesTotal>260000.00</DeduccionesTotal>');
    expect(ok.xml_document).toContain('<ComprobanteTotal>1740000.00</ComprobanteTotal>');
    expect(on_result).toHaveBeenCalledWith(
      expect.objectContaining({ employee_document: '123456', success: true }),
    );

    soap.sendNominaSync.mockClear();
    const bad = await provider.sendPayroll({
      ...run,
      items: [{ ...item, net_pay: 1700000 }],
    });
    expect(bad.success).toBe(false);
    expect(bad.raw_response?.results[0].message).toContain('no se envió');
    expect(soap.sendNominaSync).not.toHaveBeenCalled();
  });

  it('adjustment: own consecutive that moves on with each note of the same payment', async () => {
    auditFind.mockResolvedValue([
      { document_number: 'NA30101', cufe: 'c'.repeat(96) },
      // Another payment (3010) whose number starts the same.
      { document_number: 'NA301007' },
    ]);
    const r = await provider.sendAdjustment(
      {
        payroll_item_id: 301,
        employee_id: 1,
        employee_code: 'E1',
        document_type: 'CC',
        document_number: '123456',
        first_name: 'Ana',
        last_name: 'Ruiz',
        hire_date: new Date('2025-01-01T00:00:00Z'),
        base_salary: 1423500,
        worked_days: 30,
        earnings: { worked_salary: 1423500 },
        deductions: { health: 56940, pension: 56940 },
        employer_costs: {},
        net_pay: 1309620,
      },
      {
        payroll_run_id: 5,
        payroll_number: 'NOM-2026-0001',
        period_start: new Date('2026-11-01T00:00:00Z'),
        period_end: new Date('2026-11-30T00:00:00Z'),
      },
      {
        cune: 'c'.repeat(96),
        document_number: 'NEVS301',
        generation_date: '2026-12-01',
        adjustment_type: '1',
      },
    );
    expect(r).toMatchObject({ success: true, document_number: 'NA30102' });
    expect(r.xml).toContain('NumeroPred="NEVS301"');
    // Dates saved as midnight UTC do not move to the day before.
    expect(r.xml).toContain('FechaIngreso="2025-01-01"');
    expect(r.xml).toContain('FechaLiquidacionFin="2026-11-30"');
  });

  it('liquidated document: the partner amounts go into the XML as they are, with its number and period', async () => {
    const r = await provider.sendLiquidatedDocument({
      prefix: 'NEA',
      consecutive: '42',
      period_start: new Date('2026-11-01T12:00:00Z'),
      period_end: new Date('2026-11-30T12:00:00Z'),
      payroll_period: '4',
      worker: {
        worker_type: '01',
        sub_type: '00',
        high_risk_pension: false,
        document_type: '13',
        document_number: '1020304050',
        first_name: 'Laura',
        last_name: 'Gómez',
        second_last_name: 'Pérez',
        work_country: 'CO',
        work_department: '11',
        work_city: '11001',
        work_address: 'Calle 10 # 5-20',
        integral_salary: false,
        contract_type: '2',
        salary: 1423500,
        employee_code: 'EMP-001',
        hire_date: '2025-02-01',
      },
      payment: { form: '1', method: '47', payment_dates: ['2026-11-30'] },
      earnings: { worked_days: 30, base_salary: 1423500, transport_subsidy: 200000 },
      deductions: {
        health_pct: 4,
        health_amount: 56940,
        pension_pct: 4,
        pension_amount: 56940,
      },
    });

    expect(r.success).toBe(true);
    expect(r.cune).toMatch(/^[0-9a-f]{96}$/);
    expect(soap.sendNominaSync).toHaveBeenCalledWith(expect.any(String), 'test', undefined);
    const xml = r.xml as string;
    expect(xml).toContain('Prefijo="NEA"');
    expect(xml).toContain('Consecutivo="42"');
    expect(xml).toContain('PeriodoNomina="4"');
    expect(xml).toContain('FechaLiquidacionInicio="2026-11-01"');
    expect(xml).toContain('FechaLiquidacionFin="2026-11-30"');
    expect(xml).toContain('<FechaPago>2026-11-30</FechaPago>');
    // 360/30 days since the hire date (2025-02-01), both ends included.
    expect(xml).toContain('TiempoLaborado="660"');
    expect(xml).toContain('SueldoTrabajado="1423500.00"');
    expect(xml).toContain('<DevengadosTotal>1623500.00</DevengadosTotal>');
    expect(xml).toContain('<DeduccionesTotal>113880.00</DeduccionesTotal>');
    expect(xml).toContain('<ComprobanteTotal>1509620.00</ComprobanteTotal>');
    expect(auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'send_payroll',
        document_number: 'NEA42',
        cufe: r.cune,
      }),
    });
  });

  it('liquidated document: a DIAN rejection resolves with success false and its message', async () => {
    soap.sendNominaSync.mockResolvedValueOnce({
      success: false,
      status_code: '99',
      has_dian_verdict: true,
      status_message: 'Regla NIE024 rechazo',
      raw_response: '<err/>',
    });
    const r = await provider.sendLiquidatedDocument({
      prefix: 'NEA',
      consecutive: '43',
      period_start: new Date('2026-11-01T12:00:00Z'),
      period_end: new Date('2026-11-30T12:00:00Z'),
      payroll_period: '5',
      worker: {
        worker_type: '01', sub_type: '00', high_risk_pension: false, document_type: '13',
        document_number: '1', first_name: 'A', last_name: 'B', work_country: 'CO',
        work_department: '11', work_city: '11001', work_address: 'x', integral_salary: false,
        contract_type: '2', salary: 1, employee_code: '1', hire_date: '2025-01-01',
      },
      payment: { form: '1', method: '10', payment_dates: ['2026-11-30'] },
      earnings: { worked_days: 30, base_salary: 1 },
      deductions: { health_pct: 4, health_amount: 0, pension_pct: 4, pension_amount: 0 },
    });
    expect(r).toMatchObject({ success: false, message: 'Documento rechazado: Regla NIE024 rechazo' });
  });

  describe('without a verdict of the DIAN there is no rejection', () => {
    const item = {
      payroll_item_id: 301,
      employee_id: 1,
      employee_code: 'E1',
      document_type: 'CC',
      document_number: '123456',
      first_name: 'Ana',
      last_name: 'Ruiz',
      hire_date: '2025-01-01',
      base_salary: 1423500,
      worked_days: 30,
      earnings: { worked_salary: 1423500 },
      deductions: { health: 56940, pension: 56940 },
      employer_costs: {},
      net_pay: 1309620,
    };
    const run = {
      payroll_run_id: 5,
      payroll_number: 'NOM-2026-0001',
      period_start: new Date('2026-11-01T00:00:00Z'),
      period_end: new Date('2026-11-30T00:00:00Z'),
    };
    const TIMEOUT = {
      success: false,
      status_code: 'TIMEOUT',
      status_message: 'Sin respuesta de la DIAN en 30s',
      raw_response: '',
      failure_class: 'timeout',
      timed_out: true,
    };
    const ACCEPTED = {
      success: true,
      status_code: '00',
      has_dian_verdict: true,
      status_message: 'Procesado Correctamente.',
      raw_response: '',
    };
    const RULE_90 = {
      success: false,
      status_code: '99',
      has_dian_verdict: true,
      status_message: 'Validación contiene errores en campos mandatorios.',
      error_messages: ['Regla: 90, Rechazo: Documento procesado anteriormente.'],
      raw_response:
        '<b:ErrorMessage><c:string>Regla: 90, Rechazo: Documento procesado anteriormente.</c:string></b:ErrorMessage><b:IsValid>false</b:IsValid><b:StatusCode>99</b:StatusCode>',
    };
    const LOST_CUNE = 'a'.repeat(96);
    const lost = {
      id: 60,
      document_number: 'NEVS301',
      cufe: LOST_CUNE,
      request_xml: '<InformacionGeneral FechaGen="2026-12-01" HoraGen="10:00:00-05:00"/>',
    };
    const send = async (over: any = {}) => {
      const r = await provider.sendPayroll({ ...run, ...over, items: [item] });
      return r.raw_response?.results[0];
    };
    const sendNote = () =>
      provider.sendAdjustment(item, run, {
        cune: 'c'.repeat(96),
        document_number: 'NEVS301',
        generation_date: '2026-12-01',
        adjustment_type: '1',
      });

    it('M1: a lost answer stays unconfirmed, with its CUNE, number and date', async () => {
      soap.sendNominaSync.mockResolvedValue(TIMEOUT);
      expect(await send()).toMatchObject({
        success: false,
        dian_status: 'pending',
        cune: expect.stringMatching(/^[0-9a-f]{96}$/),
        document_number: 'NEVS301',
        generation_date: expect.any(String),
      });
      expect(auditUpdate).toHaveBeenLastCalledWith({
        where: { id: 70 },
        data: expect.objectContaining({ status: 'pending' }),
      });
    });

    it('M1: a lost answer that the DIAN confirms right away is accepted', async () => {
      soap.sendNominaSync.mockResolvedValue(TIMEOUT);
      soap.getStatus.mockResolvedValue(ACCEPTED);
      expect(await send()).toMatchObject({ success: true, dian_status: 'accepted' });
    });

    it('M1: sending again asks first and does not repeat what was accepted', async () => {
      auditFind.mockResolvedValue([lost]);
      soap.getStatus.mockResolvedValue(ACCEPTED);
      expect(await send()).toMatchObject({
        success: true,
        cune: LOST_CUNE,
        document_number: 'NEVS301',
        generation_date: '2026-12-01',
      });
      expect(soap.sendNominaSync).not.toHaveBeenCalled();
    });

    it('M1: a lost answer followed by rule 90 ends in the original document', async () => {
      auditFind.mockResolvedValue([lost]);
      soap.sendNominaSync.mockResolvedValue(RULE_90);
      let asked = 0;
      soap.getStatus.mockImplementation(async (cune: string) =>
        // The first time the DIAN still had it in process.
        cune === LOST_CUNE
          ? ++asked === 1
            ? { ...NOT_FOUND, status_code: '98' }
            : ACCEPTED
          : NOT_FOUND,
      );
      expect(await send()).toMatchObject({
        success: true,
        dian_status: 'accepted',
        cune: LOST_CUNE,
        generation_date: '2026-12-01',
      });
      expect(auditUpdate).toHaveBeenLastCalledWith({
        where: { id: 60 },
        data: { status: 'success', error_message: null },
      });
    });

    it('M1: rule 90 on a number that is not ours is a real rejection', async () => {
      soap.sendNominaSync.mockResolvedValue(RULE_90);
      expect(await send()).toMatchObject({
        dian_status: 'rejected',
        message: expect.stringContaining('ya tiene otro documento con el número NEVS301'),
      });
    });

    it('M1: while the DIAN does not answer, nothing goes out again', async () => {
      auditFind.mockResolvedValue([lost]);
      soap.getStatus.mockResolvedValue(TIMEOUT);
      expect(await send()).toMatchObject({ dian_status: 'pending', cune: LOST_CUNE });
      expect(soap.sendNominaSync).not.toHaveBeenCalled();
    });

    it('M1: a note whose answer was lost is recovered, not sent twice', async () => {
      const note = {
        id: 61,
        document_number: 'NA30101',
        cufe: 'b'.repeat(96),
        request_xml:
          '<TipoNota>1</TipoNota><ReemplazandoPredecesor FechaGenPred="2026-12-01"/><InformacionGeneral FechaGen="2026-12-05"/>',
      };
      auditFind.mockResolvedValue([note]);
      soap.getStatus.mockResolvedValue({ ...NOT_FOUND, status_code: '98' });
      expect(await sendNote()).toMatchObject({ success: false, dian_status: 'pending' });

      soap.getStatus.mockResolvedValue(ACCEPTED);
      expect(await sendNote()).toMatchObject({
        success: true,
        cune: note.cufe,
        document_number: 'NA30101',
        generation_date: '2026-12-05',
        adjustment_type: '1',
      });
      expect(soap.sendNominaSync).not.toHaveBeenCalled();
    });

    it('a service fault is not a rejection either', async () => {
      soap.sendNominaSync.mockResolvedValue({
        success: false,
        status_code: 's:Sender',
        status_message: 'InvalidSecurity',
        raw_response: '',
        is_soap_fault: true,
      });
      const r = await send();
      expect(r).toMatchObject({ success: false, dian_status: 'error' });
      expect(r.cune).toBeUndefined();
    });

    it('M2: the status query only rejects with a verdict', async () => {
      soap.getStatus.mockResolvedValue(TIMEOUT);
      expect((await provider.checkStatus('x')).status).toBe('pending');
      soap.getStatus.mockResolvedValue({ ...NOT_FOUND, status_code: '98' });
      expect((await provider.checkStatus('x')).status).toBe('pending');
      soap.getStatus.mockResolvedValue(ACCEPTED);
      expect((await provider.checkStatus('x')).status).toBe('accepted');
      soap.getStatus.mockResolvedValue({
        ...RULE_90,
        error_messages: ['Regla: NIE024, Rechazo: CUNE no corresponde'],
      });
      expect(await provider.checkStatus('x')).toMatchObject({
        status: 'rejected',
        message: 'Regla: NIE024, Rechazo: CUNE no corresponde',
      });
    });

    it.each([
      ['weekly', '1'],
      ['biweekly', '4'],
      ['monthly', '5'],
    ])('m3: a %s run is declared with period %s', async (frequency, code) => {
      const r = await provider.sendPayroll({ ...run, frequency, items: [item] });
      expect(r.xml_document).toContain(`PeriodoNomina="${code}"`);
    });
  });
});
