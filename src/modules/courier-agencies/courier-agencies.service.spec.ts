/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { AgenciaCourierProveedor } from '@prisma/client';
import { CourierAgenciesService } from './courier-agencies.service';

describe('CourierAgenciesService', () => {
  const prisma = {
    agenciaCourierSincronizacion: {
      create: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
    },
    agenciaCourier: {
      findMany: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  let service: CourierAgenciesService;

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.agenciaCourierSincronizacion.create.mockResolvedValue({ id: 1n });
    prisma.agenciaCourierSincronizacion.update.mockResolvedValue({});
    prisma.agenciaCourier.findMany.mockResolvedValue([]);
    prisma.agenciaCourier.upsert.mockResolvedValue({});
    prisma.agenciaCourier.updateMany.mockResolvedValue({ count: 0 });
    prisma.$transaction.mockImplementation(async (work: unknown) => {
      if (typeof work === 'function') {
        const transaction = work as (client: typeof prisma) => Promise<unknown>;
        return transaction(prisma);
      }
      return Promise.all(work as Promise<unknown>[]);
    });
    service = new CourierAgenciesService(prisma as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('guarda el catalogo completo de Shalom sin paginacion', async () => {
    mockFetch({
      success: true,
      data: [
        {
          ter_id: 392,
          nombre: 'MALVINAS',
          direccion: 'JR. GARCIA VILLON 560',
          departamento: 'LIMA',
          provincia: 'LIMA',
          ubi_id: 150101,
          latitud: '-12.04',
          longitud: '-77.04',
          ter_aereo: 1,
        },
      ],
    });

    await expect(
      service.sync(AgenciaCourierProveedor.SHALOM),
    ).resolves.toMatchObject({
      totalRecibidas: 1,
      creadas: 1,
      actualizadas: 0,
    });
    expect(prisma.agenciaCourier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          courier_externalId: {
            courier: AgenciaCourierProveedor.SHALOM,
            externalId: '392',
          },
        },
      }),
    );
    expect(prisma.agenciaCourierSincronizacion.update).toHaveBeenCalledTimes(1);
  });

  it('recorre todas las paginas de Olva antes de finalizar la sincronizacion', async () => {
    const fetchMock: jest.SpiedFunction<typeof fetch> = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        response({
          agencies: [olvaAgency('1')],
          pagination: { total_pages: 2 },
        }),
      )
      .mockResolvedValueOnce(
        response({
          agencies: [olvaAgency('2')],
          pagination: { total_pages: 2 },
        }),
      );

    await expect(
      service.sync(AgenciaCourierProveedor.OLVA),
    ).resolves.toMatchObject({
      totalRecibidas: 2,
      creadas: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(prisma.agenciaCourier.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.agenciaCourier.updateMany).toHaveBeenCalledTimes(1);
  });

  it('recorre todas las paginas de Marvisur antes de finalizar la sincronizacion', async () => {
    const fetchMock: jest.SpiedFunction<typeof fetch> = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        response({
          agencies: [marvisurAgency('7')],
          pagination: { total_pages: 2 },
        }),
      )
      .mockResolvedValueOnce(
        response({
          agencies: [marvisurAgency('8')],
          pagination: { total_pages: 2 },
        }),
      );

    await expect(
      service.sync(AgenciaCourierProveedor.MARVISUR),
    ).resolves.toMatchObject({
      totalRecibidas: 2,
      creadas: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(prisma.agenciaCourier.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.agenciaCourier.updateMany).toHaveBeenCalledTimes(1);
  });

  it('normaliza Marvisur con telefono en array, referencia y sin ubigeo', async () => {
    mockFetch({
      agencies: [
        {
          id: '7',
          name: 'ABANCAY',
          location: {
            address:
              'AV. PANAMERICANA LT. 10 KM. 2.5. SECT. NACCHERO - ABANCAY',
            department: 'APURIMAC',
            province: 'ABANCAY',
            district: 'ABANCAY',
          },
          reference: '200M PASANDO EL TERMINAL WARI PALOMINO',
          geo: { lat: -13.639144616419, lng: -72.9027672685471 },
          phones: ['930941480', '930950869'],
          hours: { text: ['LUN - SAB: 8:00 AM - 6:00 PM'] },
          services: { dropoff: true, pickup: true },
          kind: 'office',
          synced_at: '2026-11-25T12:42:53.074Z',
        },
      ],
      pagination: { total_pages: 1 },
    });

    await service.sync(AgenciaCourierProveedor.MARVISUR);

    expect(prisma.agenciaCourier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          courier: AgenciaCourierProveedor.MARVISUR,
          externalId: '7',
          nombre: 'ABANCAY',
          telefono: '930941480',
          referencia: '200M PASANDO EL TERMINAL WARI PALOMINO',
          ubigeo: null,
          registrableDestino: true,
        }),
      }),
    );
  });

  it('registra el fallo y conserva las agencias actuales si una fuente no responde', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('network unavailable'));

    await expect(service.sync(AgenciaCourierProveedor.SHALOM)).rejects.toThrow(
      'No se pudo consultar el catalogo externo',
    );
    expect(prisma.agenciaCourier.updateMany).not.toHaveBeenCalled();
    expect(prisma.agenciaCourierSincronizacion.update).toHaveBeenCalledTimes(1);
  });

  it('ordena por distancia y limita las agencias cercanas', async () => {
    prisma.agenciaCourier.findMany.mockResolvedValue([
      {
        externalId: 'lejos',
        nombre: 'Agencia lejana',
        direccion: null,
        departamento: 'LIMA',
        provincia: 'LIMA',
        distrito: 'LIMA',
        ubigeo: '150101',
        latitud: -12.2,
        longitud: -77.1,
      },
      {
        externalId: 'cerca',
        nombre: 'Agencia cercana',
        direccion: null,
        departamento: 'LIMA',
        provincia: 'LIMA',
        distrito: 'LIMA',
        ubigeo: '150101',
        latitud: -12.041,
        longitud: -77.041,
      },
    ]);

    const result = await service.browseForShipping(
      AgenciaCourierProveedor.SHALOM,
      { latitude: -12.04, longitude: -77.04, take: 1 },
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ externalId: 'cerca' });
    expect(result[0].distanceKm).toBeLessThan(1);
    expect(prisma.agenciaCourier.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          direccion: { not: null },
          latitud: { gte: -20, lte: 1 },
          longitud: { gte: -82, lte: -68 },
        }),
      }),
    );
  });

  it('limita el catalogo inicial a la primera pagina de 20 agencias', async () => {
    await service.browseForShipping(AgenciaCourierProveedor.OLVA);

    expect(prisma.agenciaCourier.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 20 }),
    );
  });

  it('guarda coordenadas vacias de Shalom como nulas', async () => {
    mockFetch({
      success: true,
      data: [
        {
          ter_id: 209,
          nombre: 'CAJA DISTRIBUCION LIMA',
          direccion: '',
          departamento: 'LIMA',
          provincia: 'LIMA',
          latitud: '',
          longitud: '',
        },
      ],
    });

    await service.sync(AgenciaCourierProveedor.SHALOM);

    expect(prisma.agenciaCourier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ latitud: null, longitud: null }),
        update: expect.objectContaining({ latitud: null, longitud: null }),
      }),
    );
  });

  it('marca como no registrable un punto sin definir y mantiene el resto', async () => {
    mockFetch({
      success: true,
      data: [
        {
          ter_id: 747,
          nombre:
            'ANCASH / HUARAZ / INDEPENDENCIA / HUARAZ PALMIRA (POR DEFINIR)',
          destino: 0,
          origen: 0,
          ubi_id: 20105,
          latitud: '-9.50',
          longitud: '-77.53',
        },
        {
          ter_id: 727,
          nombre: 'LIMA / LIMA / ATE / AV LOS VIRREYES - ATE',
          destino: 1,
          origen: 1,
          ubi_id: 150103,
          latitud: '-12.03',
          longitud: '-76.92',
        },
      ],
    });

    await service.sync(AgenciaCourierProveedor.SHALOM);

    const calls = prisma.agenciaCourier.upsert.mock.calls.map(
      (call) =>
        call[0] as {
          create: { externalId: string; registrableDestino: boolean };
        },
    );
    const porDefinir = calls.find((call) => call.create.externalId === '747');
    const destinoHabilitado = calls.find(
      (call) => call.create.externalId === '727',
    );

    expect(porDefinir?.create.registrableDestino).toBe(false);
    expect(destinoHabilitado?.create.registrableDestino).toBe(true);
  });

  function mockFetch(payload: unknown): jest.SpiedFunction<typeof fetch> {
    return jest.spyOn(global, 'fetch').mockResolvedValue(response(payload));
  }
  function response(payload: unknown) {
    return new Response(JSON.stringify(payload), { status: 200 });
  }
  function olvaAgency(id: string) {
    return {
      id,
      name: `OLVA ${id}`,
      kind: 'office',
      location: {
        address: 'AV. PRINCIPAL 123',
        department: 'LIMA',
        province: 'LIMA',
        district: 'LIMA',
        ubigeo: '150101',
      },
      geo: { lat: -12.04, lng: -77.04 },
      hours: { weekly: [] },
      services: { pickup: true },
      synced_at: '2026-11-05T00:00:00.000Z',
    };
  }
  function marvisurAgency(id: string) {
    return {
      id,
      name: `MARVISUR ${id}`,
      kind: 'office',
      location: {
        address: 'AV. PRINCIPAL 123',
        department: 'LIMA',
        province: 'LIMA',
        district: 'LIMA',
      },
      geo: { lat: -12.04, lng: -77.04 },
      phones: ['999999999'],
      hours: { text: ['LUN - SAB: 8:00 AM - 6:00 PM'] },
      services: { pickup: true },
      synced_at: '2026-11-25T00:00:00.000Z',
    };
  }
});
