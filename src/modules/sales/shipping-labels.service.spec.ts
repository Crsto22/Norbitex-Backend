/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { ShippingLabelsService } from './shipping-labels.service';

describe('ShippingLabelsService', () => {
  const prisma = {
    venta: { findFirst: jest.fn() },
    ventaEnvioEtiquetaImpresion: { createMany: jest.fn() },
  };
  const logoStorage = {
    resolveToDataUri: jest.fn(),
  };
  let service: ShippingLabelsService;

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.ventaEnvioEtiquetaImpresion.createMany.mockResolvedValue({
      count: 1,
    });
    logoStorage.resolveToDataUri.mockResolvedValue(null);
    service = new ShippingLabelsService(prisma as never, logoStorage as never);
  });

  it('genera el PDF y audita el rotulo de Shalom', async () => {
    prisma.venta.findFirst.mockResolvedValue(shalomSale());

    const result = await service.individual(1n, scope(), 7n, 'sale-1', {
      packageCount: 1,
      columns: 2,
    });

    expect(result.buffer.subarray(0, 5).toString()).toBe('%PDF-');
    expect(result.filename).toBe('etiquetas-NV01-000001.pdf');
    const audit =
      prisma.ventaEnvioEtiquetaImpresion.createMany.mock.calls[0][0].data[0];
    expect(audit.snapshot).toMatchObject({
      businessName: 'Moda Demo',
      recipientName: 'CARLA DIAZ PEREZ',
      recipientDocumentType: 'DNI',
      agencyLocation: 'CUSCO / CUSCO / WANCHAQ',
      agencyName: 'WANCHAQ HUAYRUROPATA',
      courierLogo: 'shalom.jpg',
      dateLabel: 'Martes 13/10',
      hasBusinessLogo: false,
    });
  });

  it('genera el rotulo de entrega a domicilio sin logo de courier', async () => {
    prisma.venta.findFirst.mockResolvedValue(domicilioSale());

    await service.individual(1n, scope(), 7n, 'sale-2', {
      packageCount: 1,
      columns: 1,
    });

    const audit =
      prisma.ventaEnvioEtiquetaImpresion.createMany.mock.calls[0][0].data[0];
    expect(audit.snapshot).toMatchObject({
      destinationTitle: 'DIRECCION DE ENTREGA',
      agencyName: 'Av. Los Alamos 123',
      agencyAddress: 'Ref: Frente al parque',
      footerLabel: 'DOMICILIO',
      courierLogo: null,
      dateLabel: 'Martes 13/10',
    });
  });

  it('usa el logo de Marvisur cuando la agencia es Marvisur', async () => {
    prisma.venta.findFirst.mockResolvedValue(marvisurSale());

    await service.individual(1n, scope(), 7n, 'sale-3', {
      packageCount: 1,
      columns: 2,
    });

    const audit =
      prisma.ventaEnvioEtiquetaImpresion.createMany.mock.calls[0][0].data[0];
    expect(audit.snapshot.courierLogo).toBe('marvisur.png');
  });

  function scope() {
    return {
      userId: 7n,
      branchId: null,
      visibility: 'todas',
      isOwner: true,
    };
  }

  function baseSale(publicId: string, envio: Record<string, unknown>) {
    return {
      publicId,
      correlativo: 'NV01-000001',
      empresa: {
        id: 1n,
        nombreComercial: 'Moda Demo',
        razonSocial: null,
        logoUrl: null,
        logoPdfUrl: null,
      },
      sucursal: { nombre: 'Tienda Principal' },
      cliente: {
        nombre: 'Carla Diaz',
        numeroDocumento: '45678912',
        telefono: '998877665',
        tipoDocumento: 'dni',
      },
      detalles: [{ descripcion: 'Polera', cantidad: 1 }],
      envio: {
        id: 10n,
        codigoPublico: 'Abc234Def567',
        estado: 'recibido',
        metodoEnvio: 'SHALOM',
        agencia: 'SHALOM',
        agenciaNombre: 'CUSCO / CUSCO / WANCHAQ / WANCHAQ HUAYRUROPATA',
        agenciaDireccion: 'Av. Huayruropata 1505',
        agenciaDepartamento: 'CUSCO',
        agenciaProvincia: 'CUSCO',
        agenciaDistrito: 'WANCHAQ',
        agenciaUbigeo: '080108',
        agenciaLatitud: -13.52,
        agenciaLongitud: -71.97,
        nombreCompleto: 'CARLA DIAZ PEREZ',
        dni: '45678912',
        tipoDocumento: 'DNI',
        celular: '998877665',
        fechaEnvio: new Date('2026-10-13T00:00:00.000Z'),
        createdAt: new Date('2026-10-12T15:00:00.000Z'),
        direccionEntrega: null,
        referenciaEntrega: null,
        ...envio,
      },
    };
  }

  function shalomSale() {
    return baseSale('sale-1', {});
  }

  function domicilioSale() {
    return baseSale('sale-2', {
      metodoEnvio: 'DOMICILIO',
      agencia: null,
      agenciaNombre: null,
      agenciaDireccion: null,
      agenciaDepartamento: null,
      agenciaProvincia: null,
      agenciaDistrito: null,
      direccionEntrega: 'Av. Los Alamos 123',
      referenciaEntrega: 'Frente al parque',
    });
  }

  function marvisurSale() {
    return baseSale('sale-3', {
      metodoEnvio: 'MARVISUR',
      agencia: 'MARVISUR',
      agenciaNombre: 'WANCHAQ HUAYRUROPATA',
      agenciaDireccion: 'Av. Huayruropata 1505',
    });
  }
});
