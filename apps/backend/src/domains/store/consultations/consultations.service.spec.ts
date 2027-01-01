import { ConsultationsService } from './consultations.service';

describe('ConsultationsService.getConsultationContext', () => {
  it('dice la orden de la reserva: con ella el panel recupera el ticket si se pierde la respuesta', async () => {
    const prisma = {
      bookings: {
        findFirst: jest.fn().mockResolvedValue({
          id: 77,
          order_id: 61,
          status: 'completed',
          updated_at: '2027-01-02T15:00:00.000Z',
          customer_id: 5,
          product: { id: 3, name: 'Consulta', is_consultation: true, consultation_template_id: null },
          customer: { id: 5, first_name: 'Ana', last_name: 'Prueba' },
          provider: null,
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      customer_consultation_notes: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new ConsultationsService(
      prisma as never,
      {} as never,
      { getSubmissionByBooking: jest.fn().mockResolvedValue(null) } as never,
      { getValues: jest.fn().mockResolvedValue([]) } as never,
    );
    const { booking } = await service.getConsultationContext(77);
    expect(booking).toMatchObject({ id: 77, status: 'completed', order_id: 61, updated_at: '2027-01-02T15:00:00.000Z' });
  });
});
