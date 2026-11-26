import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CajaMovimientoTipo,
  CajaSesionEstado,
  BillingEnvironment,
  ClienteTipoDocumento,
  ClienteEstado,
  CuentaPorCobrarEstado,
  Prisma,
  SerieComprobante,
  SunatEstado,
  StockMovimientoTipo,
  SucursalTipo,
  VentaEntregaEstado,
  VentaEntregaTipo,
  VentaEnvioEstado,
  VentaEnvioEstadoLogistico,
  VentaEnvioIncidenciaEstado,
  VentaEstado,
  VentaFormaPago,
  VentaPagoOrigen,
  VentaTipoComprobante,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  resolveScopedBranchId,
  scopedCreatorId,
  type CommercialScope,
} from '../../common/commercial-access';
import { parseUnitPrice } from '../../common/unit-price';
import { PlansService } from '../plans/plans.service';
import { StockService } from '../stock/stock.service';
import { getEnvioMetodo } from '../envios-config/envios-config.service';
import { CreateSaleDto } from './dto/create-sale.dto';
import { ConvertSaleDto } from './dto/convert-sale.dto';
import { DeliverSaleDto } from './dto/deliver-sale.dto';
import {
  CreateShippingIncidentDto,
  DispatchToCourierDto,
  ResolveShippingIncidentDto,
  UpdateShippingStatusDto,
} from './dto/delivery-logistics.dto';
import {
  FindDeliveriesQueryDto,
  FindComprobantesQueryDto,
  FindSalesQueryDto,
} from './dto/find-sales-query.dto';
import { FindSaleProductsQueryDto } from './dto/find-sale-products-query.dto';
import { AnnulSaleDto } from './dto/annul-sale.dto';
import { FindSeriesQueryDto } from './dto/find-series-query.dto';
import { resolveHistoryDateRange } from '../../common/history-date-range';
import { availableFiscalNoteSourceWhere } from '../../common/fiscal-note-source';
import {
  CreateSerieComprobanteDto,
  UpdateSerieComprobanteDto,
} from './dto/serie-comprobante.dto';
import {
  SunatTaxService,
  TaxInputLine,
} from '../sunat-emission/sunat-tax.service';
import { isElectronicSaleType } from '../sunat-emission/sunat-comprobante.helper';
import { SunatBajaService } from '../sunat-emission/sunat-baja.service';
import { assertSunatEnvironmentAllowed } from '../plans/sunat-plan-access';
import { BillingEmissionService } from '../billing-integration/billing-emission.service';
import { BillingIntegrationService } from '../billing-integration/billing-integration.service';
import { BillingVoidService } from '../billing-integration/billing-void.service';

const MAX_PRINTABLE_SALES = 250;

type DeliveryFilters = {
  commonWhere: Prisma.VentaWhereInput;
  commonAnd: Prisma.VentaWhereInput[];
  modeWhere: Prisma.VentaWhereInput;
  readyWhere: Prisma.VentaWhereInput;
  stateWhere: (
    requested: NonNullable<FindDeliveriesQueryDto['estado']>,
  ) => Prisma.VentaWhereInput;
  orderBy: Prisma.VentaOrderByWithRelationInput[];
};

const ventaInclude = {
  sucursal: { select: { id: true, nombre: true } },
  cliente: {
    select: {
      id: true,
      nombre: true,
      tipoDocumento: true,
      numeroDocumento: true,
      telefono: true,
    },
  },
  serieComprobante: {
    select: { id: true, serie: true, tipoComprobante: true },
  },
  cajaSesion: {
    select: { publicId: true, estado: true, openedAt: true, closedAt: true },
  },
  sunatBajaLote: {
    select: {
      tipoEnvio: true,
      fechaGeneracion: true,
      correlativo: true,
      sunatXmlKey: true,
      sunatCdrKey: true,
    },
  },
  creadoPor: { select: { id: true, nombre: true, apellido: true } },
  entregas: {
    select: {
      createdAt: true,
      tipo: true,
      numeroConstancia: true,
      notas: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 1,
  },
  envio: {
    include: {
      incidencias: {
        orderBy: { createdAt: 'desc' },
        take: 10,
      },
      historial: {
        orderBy: { createdAt: 'desc' },
        take: 20,
      },
    },
  },
  detalles: {
    include: {
      productoVariante: {
        include: {
          producto: {
            select: { id: true, nombre: true, publicId: true, tipo: true },
          },
          productoColor: {
            include: {
              color: { select: { id: true, nombre: true, hex: true } },
              imagenes: {
                orderBy: [{ esPrincipal: 'desc' }, { orden: 'asc' }],
                take: 1,
              },
            },
          },
          talla: { select: { id: true, nombre: true } },
        },
      },
    },
  },
  pagos: {
    include: {
      metodoPago: {
        select: {
          id: true,
          nombre: true,
          nombreKey: true,
          codigo: true,
          esSistema: true,
          permiteVuelto: true,
        },
      },
    },
  },
  cuentaPorCobrar: {
    include: { cuotas: { orderBy: { numero: 'asc' } } },
  },
} satisfies Prisma.VentaInclude;

type VentaWithRelations = Prisma.VentaGetPayload<{
  include: typeof ventaInclude;
}>;

const saleProductGroupInclude = {
  marca: true,
  categoria: true,
  unidadMedida: true,
  tipoAfectacionIgv: true,
  variantes: {
    where: {
      activo: true,
      deletedAt: null,
      productoColor: { activo: true },
    },
    include: {
      productoColor: {
        include: {
          color: true,
          imagenes: {
            orderBy: [{ esPrincipal: 'desc' }, { orden: 'asc' }, { id: 'asc' }],
            take: 1,
          },
        },
      },
      talla: true,
      inventarios: {
        include: { sucursal: true },
        orderBy: { id: 'asc' },
      },
    },
    orderBy: [
      { productoColor: { color: { nombre: 'asc' } } },
      { talla: { nombre: 'asc' } },
    ],
  },
} satisfies Prisma.ProductoInclude;

type SaleProductGroup = Prisma.ProductoGetPayload<{
  include: typeof saleProductGroupInclude;
}>;

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly sunatTaxService: SunatTaxService,
    private readonly sunatBajaService: SunatBajaService,
    private readonly plansService: PlansService,
    private readonly stockService: StockService,
    private readonly billingEmissionService: BillingEmissionService,
    private readonly billingIntegrationService: BillingIntegrationService,
    private readonly billingVoidService: BillingVoidService,
  ) {}

  // ── Series ─────────────────────────────────────────────────────────

  async findSeries(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindSeriesQueryDto,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const search = query.search?.trim();
    const sucursalId = resolveScopedBranchId(scope, query.sucursalId);

    const where: Prisma.SerieComprobanteWhereInput = {
      empresaId,
      ...(query.tipoComprobante
        ? { tipoComprobante: query.tipoComprobante }
        : {}),
      ...(query.activo !== undefined ? { activo: query.activo } : {}),
      ...(sucursalId
        ? {
            OR: [
              { aplicaTodasSucursales: true },
              { sucursales: { some: { sucursalId } } },
            ],
          }
        : {}),
      ...(search ? { serie: { contains: search, mode: 'insensitive' } } : {}),
    };

    const [series, total] = await this.prisma.$transaction([
      this.prisma.serieComprobante.findMany({
        where,
        include: {
          sucursales: {
            include: {
              sucursal: { select: { id: true, nombre: true } },
            },
            orderBy: { sucursalId: 'asc' },
          },
        },
        orderBy: [
          { tipoComprobante: 'asc' },
          { esPrincipal: 'desc' },
          { serie: 'asc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.serieComprobante.count({ where }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      data: series.map((s) => ({
        id: s.id.toString(),
        tipoComprobante: s.tipoComprobante,
        serie: s.serie,
        numeroActual: s.numeroActual,
        esPrincipal: s.esPrincipal,
        aplicaTodasSucursales: s.aplicaTodasSucursales,
        sucursales: s.sucursales.map((assignment) => ({
          id: assignment.sucursal.id.toString(),
          nombre: assignment.sucursal.nombre,
        })),
        activo: s.activo,
        createdAt: s.createdAt.toISOString(),
      })),
      meta: { page, limit, total, totalPages },
    };
  }

  async createSerie(empresaId: bigint, dto: CreateSerieComprobanteDto) {
    const serieCode = dto.serie.trim().toUpperCase();
    this.validateElectronicSerie(dto.tipoComprobante, serieCode);
    const aplicaTodasSucursales = dto.aplicaTodasSucursales ?? true;
    const sucursalIds = await this.resolveSerieSucursalIds(
      empresaId,
      aplicaTodasSucursales,
      dto.sucursalIds ?? [],
    );

    await this.ensureSerieScopeAvailable({
      empresaId,
      tipoComprobante: dto.tipoComprobante,
      aplicaTodasSucursales,
      sucursalIds,
      activo: true,
    });

    const serie = await this.prisma.$transaction(async (tx) => {
      if (dto.esPrincipal) {
        await tx.serieComprobante.updateMany({
          where: {
            empresaId,
            tipoComprobante: dto.tipoComprobante,
            esPrincipal: true,
          },
          data: { esPrincipal: false },
        });
      }

      return tx.serieComprobante.create({
        data: {
          empresaId,
          tipoComprobante: dto.tipoComprobante,
          serie: serieCode,
          esPrincipal: dto.esPrincipal ?? false,
          aplicaTodasSucursales,
          sucursales: aplicaTodasSucursales
            ? undefined
            : {
                create: sucursalIds.map((sucursalId) => ({
                  empresaId,
                  sucursalId,
                })),
              },
        },
        include: {
          sucursales: {
            include: {
              sucursal: { select: { id: true, nombre: true } },
            },
            orderBy: { sucursalId: 'asc' },
          },
        },
      });
    });

    return this.withBillingSeriesSync(
      empresaId,
      serie.tipoComprobante,
      this.toSerieResponse(serie),
    );
  }

  async updateSerie(
    empresaId: bigint,
    serieId: string,
    dto: UpdateSerieComprobanteDto,
  ) {
    const serie = await this.prisma.serieComprobante.findFirst({
      where: { id: BigInt(serieId), empresaId },
      include: { sucursales: true },
    });
    if (!serie) {
      throw new NotFoundException('Serie no encontrada');
    }

    const aplicaTodasSucursales =
      dto.aplicaTodasSucursales ?? serie.aplicaTodasSucursales;
    const sucursalIds = await this.resolveSerieSucursalIds(
      empresaId,
      aplicaTodasSucursales,
      dto.sucursalIds ?? serie.sucursales.map((s) => s.sucursalId.toString()),
    );
    const activo = dto.activo ?? serie.activo;

    await this.ensureSerieScopeAvailable({
      empresaId,
      tipoComprobante: serie.tipoComprobante,
      aplicaTodasSucursales,
      sucursalIds,
      activo,
      excludeSerieId: serie.id,
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.esPrincipal === true) {
        await tx.serieComprobante.updateMany({
          where: {
            empresaId,
            tipoComprobante: serie.tipoComprobante,
            esPrincipal: true,
          },
          data: { esPrincipal: false },
        });
      }

      await tx.serieComprobanteSucursal.deleteMany({
        where: { serieComprobanteId: serie.id },
      });

      return tx.serieComprobante.update({
        where: { id: serie.id },
        data: {
          ...(dto.esPrincipal !== undefined
            ? { esPrincipal: dto.esPrincipal }
            : {}),
          ...(dto.activo !== undefined ? { activo: dto.activo } : {}),
          aplicaTodasSucursales,
          sucursales: aplicaTodasSucursales
            ? undefined
            : {
                create: sucursalIds.map((sucursalId) => ({
                  empresaId,
                  sucursalId,
                })),
              },
        },
        include: {
          sucursales: {
            include: {
              sucursal: { select: { id: true, nombre: true } },
            },
            orderBy: { sucursalId: 'asc' },
          },
        },
      });
    });

    return this.withBillingSeriesSync(
      empresaId,
      updated.tipoComprobante,
      this.toSerieResponse(updated),
    );
  }

  // ── Create Sale ────────────────────────────────────────────────────

  async create(empresaId: bigint, scope: CommercialScope, dto: CreateSaleDto) {
    const existingSale = await this.findByRequestId(empresaId, dto.requestId);
    if (existingSale) {
      return this.toVentaResponse(existingSale);
    }

    const effectiveBranchId = resolveScopedBranchId(scope, dto.sucursalId);
    if (scope.branchId && !effectiveBranchId) {
      throw new BadRequestException('Debes usar tu sucursal asignada');
    }
    dto.sucursalId = effectiveBranchId?.toString();
    const userId = scope.userId.toString();
    const usuarioId = BigInt(userId);
    const electronicSale = isElectronicSaleType(dto.tipoComprobante);
    const billingContext = electronicSale
      ? await this.getBillingContext(empresaId)
      : { enabled: false, environment: BillingEnvironment.BETA };
    const formaPago = dto.formaPago ?? VentaFormaPago.CONTADO;

    if (formaPago === VentaFormaPago.CREDITO) {
      await this.plansService.assertModulesIncluded(empresaId, [
        'cuentas-cobrar',
      ]);
    }

    const sucursal = dto.sucursalId
      ? await this.prisma.sucursal.findFirst({
          where: {
            id: BigInt(dto.sucursalId),
            empresaId,
            estado: 'activo',
            tipo: SucursalTipo.tienda,
          },
          select: { id: true, modoCajaHabilitado: true },
        })
      : null;

    if (dto.sucursalId) {
      if (!sucursal) {
        throw new NotFoundException('Sucursal no encontrada');
      }
    }

    if (sucursal?.modoCajaHabilitado) {
      const openCashRegister = await this.prisma.cajaSesion.findFirst({
        where: {
          empresaId,
          sucursalId: sucursal.id,
          usuarioId,
          estado: CajaSesionEstado.abierta,
        },
        select: { id: true },
      });

      if (!openCashRegister) {
        throw new BadRequestException(
          'Debes abrir caja en esta sucursal antes de vender',
        );
      }
    }

    const cliente = dto.clienteId
      ? await this.prisma.cliente.findFirst({
          where: { id: BigInt(dto.clienteId), empresaId },
        })
      : null;

    if (dto.clienteId && !cliente) {
      throw new NotFoundException('Cliente no encontrado');
    }

    if (
      formaPago === VentaFormaPago.CREDITO &&
      (!cliente ||
        cliente.estado !== ClienteEstado.activo ||
        cliente.tipoDocumento === ClienteTipoDocumento.sin_documento ||
        !cliente.numeroDocumento)
    ) {
      throw new BadRequestException(
        'La venta al credito requiere un cliente activo e identificado',
      );
    }

    if (electronicSale && !billingContext.enabled) {
      await this.validateSunatSalePrerequisites(empresaId);
    }

    const varianteIds = dto.detalles.map((d) => BigInt(d.productoVarianteId));
    const variantes = await this.prisma.productoVariante.findMany({
      where: {
        id: { in: varianteIds },
        empresaId,
        activo: true,
        deletedAt: null,
      },
      include: {
        producto: {
          include: {
            unidadMedida: true,
            tipoAfectacionIgv: true,
          },
        },
      },
    });

    if (variantes.length !== varianteIds.length) {
      throw new NotFoundException('Una o mas variantes no encontradas');
    }

    const varianteMap = new Map(variantes.map((v) => [v.id.toString(), v]));

    const metodoPagoIds = dto.pagos.map((p) => BigInt(p.metodoPagoId));
    const metodosPago = await this.prisma.metodoPago.findMany({
      where: {
        id: { in: metodoPagoIds },
        empresaId,
        estado: 'activo',
        deletedAt: null,
      },
    });

    if (metodosPago.length !== metodoPagoIds.length) {
      throw new NotFoundException('Uno o mas metodos de pago no encontrados');
    }
    const metodoPagoMap = new Map(
      metodosPago.map((method) => [method.id.toString(), method]),
    );

    const serie = await this.resolveSerie(
      empresaId,
      dto.tipoComprobante,
      dto.sucursalId ? BigInt(dto.sucursalId) : null,
    );

    if (electronicSale) {
      this.validateElectronicSerie(dto.tipoComprobante, serie.serie);
      if (billingContext.enabled) {
        await this.validateBillingSalePrerequisites(
          empresaId,
          billingContext.environment,
          serie.id,
          sucursal?.id ?? null,
        );
      }
    }

    const sunatConfig = electronicSale
      ? await this.prisma.sunatConfig.findUnique({
          where: { empresaId },
          select: { igvPorcentaje: true },
        })
      : null;
    const igvPorcentaje = sunatConfig?.igvPorcentaje ?? new Prisma.Decimal(18);
    const taxLines: TaxInputLine[] = [];

    for (const detalle of dto.detalles) {
      const variante = varianteMap.get(detalle.productoVarianteId)!;
      const precioUnitario = detalle.precioUnitario
        ? parseUnitPrice(detalle.precioUnitario)
        : variante.precioVenta;

      taxLines.push({
        productoVarianteId: BigInt(detalle.productoVarianteId),
        cantidad: detalle.cantidad,
        precioUnitario,
        descuentoTipo: detalle.descuentoTipo ?? null,
        descuentoValor: detalle.descuentoValor
          ? new Prisma.Decimal(detalle.descuentoValor)
          : null,
        descripcion: variante.producto.nombre,
        unidadMedidaCodigo: variante.producto.unidadMedida.codigo,
        tipoAfectacionIgvCodigo: variante.producto.tipoAfectacionIgv.codigo,
      });
    }

    const calculated = this.sunatTaxService.calculate({
      tipoComprobante: dto.tipoComprobante,
      lines: taxLines,
      descuentoTipo: dto.descuentoTipo,
      descuentoValor: dto.descuentoValor
        ? new Prisma.Decimal(dto.descuentoValor)
        : null,
      igvPorcentaje,
    });

    const subtotal = calculated.subtotal;
    const descuentoGlobalMonto = calculated.descuentoMonto;
    const total = calculated.total;

    this.validateSaleCustomerRequirements(dto.tipoComprobante, cliente, total);

    const detallesData: Prisma.VentaDetalleUncheckedCreateWithoutVentaInput[] =
      calculated.lines.map((line) => ({
        productoVarianteId: line.productoVarianteId,
        descripcion: line.descripcion,
        cantidad: line.cantidad,
        cantidadEntregada: line.cantidad,
        unidadMedidaCodigo: line.unidadMedidaCodigo,
        tipoAfectacionIgvCodigo: line.tipoAfectacionIgvCodigo,
        precioUnitario: line.precioUnitario,
        valorUnitario: line.valorUnitario,
        descuentoTipo: line.descuentoTipo,
        descuentoValor: line.descuentoValor,
        descuentoMonto: line.descuentoMonto,
        valorVenta: line.valorVenta,
        igvMonto: line.igvMonto,
        subtotal: line.subtotal,
        total: line.total,
        afectaStock:
          varianteMap.get(line.productoVarianteId.toString())?.producto
            .controlaStock ?? true,
      }));

    const pagoTotal = dto.pagos.reduce(
      (sum, p) => sum.add(this.parseDecimalAmount(p.monto, 'monto')),
      new Prisma.Decimal(0),
    );

    if (formaPago === VentaFormaPago.CONTADO && !pagoTotal.equals(total)) {
      throw new BadRequestException(
        `El total de pagos (${pagoTotal.toFixed(2)}) no coincide con el total de la venta (${total.toFixed(2)})`,
      );
    }

    if (formaPago === VentaFormaPago.CREDITO && pagoTotal.gte(total)) {
      throw new BadRequestException(
        'Una venta al credito debe mantener un saldo pendiente mayor a cero',
      );
    }

    if (formaPago === VentaFormaPago.CONTADO && dto.credito) {
      throw new BadRequestException(
        'Una venta al contado no puede incluir un cronograma de credito',
      );
    }

    const saldoCredito = total.sub(pagoTotal);
    const cuotasCredito =
      formaPago === VentaFormaPago.CREDITO
        ? this.validateCreditSchedule(dto, saldoCredito)
        : [];

    const pagosData = dto.pagos.map((p) => {
      const metodoPago = metodoPagoMap.get(p.metodoPagoId)!;
      const monto = this.parseDecimalAmount(p.monto, 'monto');
      const montoRecibido = p.montoRecibido
        ? this.parseDecimalAmount(p.montoRecibido, 'montoRecibido')
        : monto;

      if (montoRecibido.lt(monto)) {
        throw new BadRequestException(
          'El monto recibido no puede ser menor al monto aplicado',
        );
      }

      if (!metodoPago.permiteVuelto && !montoRecibido.equals(monto)) {
        throw new BadRequestException(
          `${metodoPago.nombre} no permite vuelto; el monto recibido debe coincidir con el monto aplicado`,
        );
      }

      const vuelto = metodoPago.permiteVuelto
        ? montoRecibido.sub(monto)
        : new Prisma.Decimal(0);

      return {
        metodoPagoId: metodoPago.id,
        monto,
        montoRecibido: p.montoRecibido ? montoRecibido : null,
        vuelto,
        referencia: p.referencia ?? null,
        origen: VentaPagoOrigen.venta,
        creadoPorId: usuarioId,
      };
    });

    const venta = await this.prisma
      .$transaction(
        async (tx) => {
          const documentAllowance =
            await this.plansService.assessDocumentAllowance(tx, empresaId);
          const cajaSesion = sucursal?.modoCajaHabilitado
            ? await tx.cajaSesion.findFirst({
                where: {
                  empresaId,
                  sucursalId: sucursal.id,
                  usuarioId,
                  estado: CajaSesionEstado.abierta,
                },
                select: { id: true },
              })
            : null;

          if (sucursal?.modoCajaHabilitado && !cajaSesion) {
            throw new BadRequestException(
              'Debes abrir caja en esta sucursal antes de vender',
            );
          }

          const codigoInterno = await this.generateInternalSaleCode(
            tx,
            empresaId,
            new Date(),
          );
          const useBilling = electronicSale && billingContext.enabled;
          const updatedSerie = await tx.serieComprobante.update({
            where: { id: serie.id },
            data: useBilling
              ? { numeroProvisionalActual: { increment: 1 } }
              : { numeroActual: { increment: 1 } },
          });

          const numero = useBilling
            ? -updatedSerie.numeroProvisionalActual
            : updatedSerie.numeroActual;
          const correlativo = useBilling
            ? codigoInterno
            : `${serie.serie}-${numero.toString().padStart(6, '0')}`;

          const ventaData = await tx.venta.create({
            data: {
              empresaId,
              codigoInterno,
              requestId: dto.requestId ?? null,
              sucursalId: dto.sucursalId ? BigInt(dto.sucursalId) : null,
              clienteId: dto.clienteId ? BigInt(dto.clienteId) : null,
              tipoComprobante: dto.tipoComprobante,
              serieComprobanteId: serie.id,
              serie: serie.serie,
              numero,
              correlativo,
              moneda: 'PEN',
              formaPago,
              descuentoTipo: dto.descuentoTipo ?? null,
              descuentoValor: dto.descuentoValor
                ? new Prisma.Decimal(dto.descuentoValor)
                : null,
              subtotal,
              descuentoMonto: descuentoGlobalMonto,
              igvPorcentaje: calculated.igvPorcentaje,
              opGravadas: calculated.opGravadas,
              opExoneradas: calculated.opExoneradas,
              opInafectas: calculated.opInafectas,
              igvMonto: calculated.igvMonto,
              total,
              estado: VentaEstado.completada,
              recojoPosterior: false,
              recojoHasta: null,
              estadoEntrega: VentaEntregaEstado.entregada,
              sunatEstado: electronicSale
                ? SunatEstado.pendiente_envio
                : SunatEstado.no_aplica,
              billingEnvironment: useBilling
                ? billingContext.environment
                : null,
              billingStatus: useBilling ? 'QUEUED' : null,
              billingUpdatedAt: useBilling ? new Date() : null,
              observaciones: dto.observaciones ?? null,
              creadoPorId: usuarioId,
              cajaSesionId: cajaSesion?.id ?? null,
              esExcedentePlan: documentAllowance.isOverage,
              precioExcedentePlan: documentAllowance.unitPrice,
              detalles: {
                create: detallesData.map((d) => ({
                  productoVarianteId: d.productoVarianteId,
                  descripcion: d.descripcion,
                  cantidad: d.cantidad,
                  cantidadEntregada: d.cantidadEntregada,
                  unidadMedidaCodigo: d.unidadMedidaCodigo,
                  tipoAfectacionIgvCodigo: d.tipoAfectacionIgvCodigo,
                  precioUnitario: d.precioUnitario,
                  valorUnitario: d.valorUnitario,
                  descuentoTipo: d.descuentoTipo,
                  descuentoValor: d.descuentoValor,
                  descuentoMonto: d.descuentoMonto,
                  valorVenta: d.valorVenta,
                  igvMonto: d.igvMonto,
                  subtotal: d.subtotal,
                  total: d.total,
                  afectaStock: d.afectaStock,
                })),
              },
              pagos: {
                create: pagosData.map((p) => ({
                  metodoPagoId: p.metodoPagoId,
                  monto: p.monto,
                  montoRecibido: p.montoRecibido,
                  vuelto: p.vuelto,
                  referencia: p.referencia,
                })),
              },
            },
            include: ventaInclude,
          });

          if (electronicSale && useBilling) {
            await this.billingEmissionService.enqueue(tx, {
              empresaId,
              ventaId: ventaData.id,
              environment: billingContext.environment,
              publicId: ventaData.publicId,
            });
          } else if (electronicSale) {
            await tx.sunatJob.upsert({
              where: {
                tipoDocumento_documentoId: {
                  tipoDocumento: 'venta',
                  documentoId: ventaData.id,
                },
              },
              create: {
                empresaId,
                tipoDocumento: 'venta',
                documentoId: ventaData.id,
                estado: 'pendiente_envio',
                nextRetryAt: new Date(),
              },
              update: {
                estado: 'pendiente_envio',
                intentos: 0,
                ultimoCodigo: null,
                ultimoError: null,
                lockedAt: null,
                lastAttemptAt: null,
                processedAt: null,
                nextRetryAt: new Date(),
              },
            });
          }

          if (formaPago === VentaFormaPago.CREDITO) {
            await tx.cuentaPorCobrar.create({
              data: {
                empresaId,
                ventaId: ventaData.id,
                clienteId: cliente!.id,
                sucursalId: ventaData.sucursalId,
                moneda: ventaData.moneda,
                totalVenta: total,
                adelanto: pagoTotal,
                saldoInicial: saldoCredito,
                saldoPendiente: saldoCredito,
                estado: pagoTotal.gt(0)
                  ? CuentaPorCobrarEstado.parcial
                  : CuentaPorCobrarEstado.pendiente,
                primerVencimiento: cuotasCredito.reduce(
                  (earliest, cuota) =>
                    cuota.fechaVencimiento < earliest
                      ? cuota.fechaVencimiento
                      : earliest,
                  cuotasCredito[0].fechaVencimiento,
                ),
                cuotas: {
                  create: cuotasCredito.map((cuota) => ({
                    numero: cuota.numero,
                    fechaVencimiento: cuota.fechaVencimiento,
                    montoOriginal: cuota.monto,
                    saldo: cuota.monto,
                  })),
                },
              },
            });
          }

          if (cajaSesion) {
            await tx.cajaMovimiento.createMany({
              data: ventaData.pagos.map((p) => ({
                empresaId,
                cajaSesionId: cajaSesion.id,
                ventaId: ventaData.id,
                ventaPagoId: p.id,
                metodoPagoId: p.metodoPagoId,
                tipo: CajaMovimientoTipo.venta,
                monto: p.monto,
                motivo: `Venta ${ventaData.correlativo}`,
                referencia: p.referencia,
                creadoPorId: usuarioId,
              })),
            });
          }

          if (dto.sucursalId) {
            const sucursalIdBigint = BigInt(dto.sucursalId);
            for (const detalle of detallesData) {
              if (!detalle.afectaStock) continue;

              await this.stockService.changeStock(tx, {
                empresaId,
                sucursalId: sucursalIdBigint,
                productoVarianteId: BigInt(detalle.productoVarianteId),
                delta: -detalle.cantidad,
                tipo: StockMovimientoTipo.venta,
                motivo: `Venta ${ventaData.correlativo}`,
                creadoPorId: usuarioId,
                referenciaTipo: 'venta',
                referenciaId: ventaData.id,
              });
            }
          }

          return ventaData;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      )
      .catch(async (error: unknown) => {
        const existingAfterRace = await this.findByRequestId(
          empresaId,
          dto.requestId,
        );
        if (existingAfterRace && this.isUniqueConstraintError(error)) {
          return existingAfterRace;
        }
        throw error;
      });

    return this.toVentaResponse(venta);
  }

  async convertSaleDocument(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    dto: ConvertSaleDto,
  ) {
    if (
      dto.tipoComprobante !== VentaTipoComprobante.boleta &&
      dto.tipoComprobante !== VentaTipoComprobante.factura
    ) {
      throw new BadRequestException(
        'Solo se puede convertir a boleta o factura',
      );
    }

    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: { detalles: { orderBy: { id: 'asc' } } },
    });

    if (!venta) {
      throw new NotFoundException('Venta no encontrada');
    }

    if (venta.tipoComprobante !== VentaTipoComprobante.nota_venta) {
      throw new BadRequestException(
        'Solo se puede convertir una nota de venta',
      );
    }

    if (venta.estado !== VentaEstado.completada) {
      throw new BadRequestException(
        'Solo se puede convertir una venta completada',
      );
    }

    const clienteId = dto.clienteId ? BigInt(dto.clienteId) : venta.clienteId;
    const cliente = clienteId
      ? await this.prisma.cliente.findFirst({
          where: { id: clienteId, empresaId },
        })
      : null;

    if (clienteId && !cliente) {
      throw new NotFoundException('Cliente no encontrado');
    }

    this.validateSaleCustomerRequirements(
      dto.tipoComprobante,
      cliente,
      venta.total,
    );
    const billingContext = await this.getBillingContext(empresaId);
    if (!billingContext.enabled) {
      await this.validateSunatSalePrerequisites(empresaId);
    }

    const serie = await this.resolveSerie(
      empresaId,
      dto.tipoComprobante,
      venta.sucursalId,
    );
    this.validateElectronicSerie(dto.tipoComprobante, serie.serie);
    if (billingContext.enabled) {
      await this.validateBillingSalePrerequisites(
        empresaId,
        billingContext.environment,
        serie.id,
        venta.sucursalId,
      );
    }

    const sunatConfig = await this.prisma.sunatConfig.findUnique({
      where: { empresaId },
      select: { igvPorcentaje: true },
    });
    const igvPorcentaje = sunatConfig?.igvPorcentaje ?? new Prisma.Decimal(18);
    const calculated = this.sunatTaxService.calculate({
      tipoComprobante: dto.tipoComprobante,
      lines: venta.detalles.map((detalle) => ({
        productoVarianteId: detalle.productoVarianteId,
        cantidad: detalle.cantidad,
        precioUnitario: detalle.precioUnitario,
        descuentoTipo: detalle.descuentoTipo,
        descuentoValor: detalle.descuentoValor,
        descripcion: detalle.descripcion,
        unidadMedidaCodigo: detalle.unidadMedidaCodigo,
        tipoAfectacionIgvCodigo: detalle.tipoAfectacionIgvCodigo,
      })),
      descuentoTipo: venta.descuentoTipo ?? undefined,
      descuentoValor: venta.descuentoValor,
      igvPorcentaje,
    });

    const converted = await this.prisma.$transaction(
      async (tx) => {
        const updatedSerie = await tx.serieComprobante.update({
          where: { id: serie.id },
          data: billingContext.enabled
            ? { numeroProvisionalActual: { increment: 1 } }
            : { numeroActual: { increment: 1 } },
        });
        const numero = billingContext.enabled
          ? -updatedSerie.numeroProvisionalActual
          : updatedSerie.numeroActual;
        const correlativo = billingContext.enabled
          ? venta.codigoInterno
          : `${serie.serie}-${numero.toString().padStart(6, '0')}`;

        await Promise.all(
          calculated.lines.map((line, index) =>
            tx.ventaDetalle.update({
              where: { id: venta.detalles[index].id },
              data: {
                valorUnitario: line.valorUnitario,
                descuentoMonto: line.descuentoMonto,
                valorVenta: line.valorVenta,
                igvMonto: line.igvMonto,
                subtotal: line.subtotal,
                total: line.total,
              },
            }),
          ),
        );

        const ventaData = await tx.venta.update({
          where: { id: venta.id },
          data: {
            clienteId: clienteId ?? null,
            tipoComprobante: dto.tipoComprobante,
            serieComprobanteId: serie.id,
            serie: serie.serie,
            numero,
            correlativo,
            subtotal: calculated.subtotal,
            descuentoMonto: calculated.descuentoMonto,
            igvPorcentaje: calculated.igvPorcentaje,
            opGravadas: calculated.opGravadas,
            opExoneradas: calculated.opExoneradas,
            opInafectas: calculated.opInafectas,
            igvMonto: calculated.igvMonto,
            total: calculated.total,
            sunatEstado: SunatEstado.pendiente_envio,
            sunatCodigo: null,
            sunatMensaje: null,
            sunatHash: null,
            sunatXmlKey: null,
            sunatCdrKey: null,
            sunatEnviadoAt: null,
            sunatRespondidoAt: null,
            billingEnvironment: billingContext.enabled
              ? billingContext.environment
              : null,
            billingStatus: billingContext.enabled ? 'QUEUED' : null,
            billingUpdatedAt: billingContext.enabled ? new Date() : null,
            billingLastError: null,
          },
          include: ventaInclude,
        });

        if (clienteId) {
          await tx.cuentaPorCobrar.updateMany({
            where: { ventaId: venta.id },
            data: { clienteId },
          });
        }

        if (billingContext.enabled) {
          await this.billingEmissionService.enqueue(tx, {
            empresaId,
            ventaId: venta.id,
            environment: billingContext.environment,
            publicId: venta.publicId,
          });
        } else {
          await tx.sunatJob.upsert({
            where: {
              tipoDocumento_documentoId: {
                tipoDocumento: 'venta',
                documentoId: venta.id,
              },
            },
            create: {
              empresaId,
              tipoDocumento: 'venta',
              documentoId: venta.id,
              estado: 'pendiente_envio',
              nextRetryAt: new Date(),
            },
            update: {
              estado: 'pendiente_envio',
              intentos: 0,
              ultimoCodigo: null,
              ultimoError: null,
              lockedAt: null,
              lastAttemptAt: null,
              processedAt: null,
              nextRetryAt: new Date(),
            },
          });
        }

        return ventaData;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    return this.toVentaResponse(converted);
  }

  async findByRequestIdResponse(empresaId: bigint, requestId?: string) {
    const sale = await this.findByRequestId(empresaId, requestId);
    return sale ? this.toVentaResponse(sale) : null;
  }

  async usesBilling(empresaId: bigint, publicId: string) {
    const sale = await this.prisma.venta.findFirst({
      where: { empresaId, publicId },
      select: { billingEnvironment: true },
    });
    if (!sale) throw new NotFoundException('Venta no encontrada');
    return sale.billingEnvironment !== null;
  }

  private findByRequestId(empresaId: bigint, requestId?: string) {
    if (!requestId) return null;
    return this.prisma.venta.findFirst({
      where: { empresaId, requestId },
      include: ventaInclude,
    });
  }

  private isUniqueConstraintError(error: unknown) {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    );
  }

  // ── Find All Sales ─────────────────────────────────────────────────

  async findAll(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindSalesQueryDto,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const search = query.search?.trim();

    const where: Prisma.VentaWhereInput = {
      empresaId,
      createdAt: resolveHistoryDateRange(query),
      ...(query.tipoComprobante
        ? { tipoComprobante: query.tipoComprobante }
        : {}),
      ...(query.estado ? { estado: query.estado } : {}),
      ...(resolveScopedBranchId(scope, query.sucursalId)
        ? { sucursalId: resolveScopedBranchId(scope, query.sucursalId)! }
        : {}),
      ...(scopedCreatorId(scope)
        ? { creadoPorId: scopedCreatorId(scope)! }
        : {}),
      ...(query.clienteId ? { clienteId: BigInt(query.clienteId) } : {}),
      ...(search
        ? {
            OR: [
              {
                correlativo: {
                  contains: search,
                  mode: 'insensitive',
                },
              },
              {
                cliente: {
                  nombre: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [ventas, total] = await this.prisma.$transaction([
      this.prisma.venta.findMany({
        where,
        include: ventaInclude,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.venta.count({ where }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      data: ventas.map((v) => this.toVentaResponse(v)),
      meta: { page, limit, total, totalPages },
    };
  }

  async findComprobantes(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindComprobantesQueryDto,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const search = query.search?.trim();
    const noteEligibility = query.noteEligibility;

    const where: Prisma.VentaWhereInput = {
      empresaId,
      createdAt: resolveHistoryDateRange(query),
      ...(scope.branchId ? { sucursalId: scope.branchId } : {}),
      ...(scopedCreatorId(scope)
        ? { creadoPorId: scopedCreatorId(scope)! }
        : {}),
      tipoComprobante: query.tipoComprobante
        ? query.tipoComprobante
        : { in: [VentaTipoComprobante.factura, VentaTipoComprobante.boleta] },
      ...(query.sunatEstado ? { sunatEstado: query.sunatEstado } : {}),
      ...(noteEligibility
        ? {
            AND: [
              availableFiscalNoteSourceWhere,
              { clienteId: { not: null } },
              noteEligibility === 'debit'
                ? {
                    billingStatus: {
                      in: ['ACCEPTED', 'ACCEPTED_WITH_OBSERVATIONS'],
                    },
                  }
                : {
                    OR: [
                      {
                        billingStatus: {
                          in: ['ACCEPTED', 'ACCEPTED_WITH_OBSERVATIONS'],
                        },
                      },
                      {
                        billingDocumentId: null,
                        sunatEstado: { in: ['aceptado', 'observado'] },
                      },
                    ],
                  },
            ],
          }
        : {}),
      ...(search
        ? {
            OR: [
              {
                correlativo: {
                  contains: search,
                  mode: 'insensitive',
                },
              },
              {
                sunatCodigo: {
                  contains: search,
                  mode: 'insensitive',
                },
              },
              {
                cliente: {
                  nombre: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
              },
              {
                cliente: {
                  numeroDocumento: {
                    contains: search,
                    mode: 'insensitive',
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [comprobantes, total, groupedSummary, acceptedTotals] =
      await this.prisma.$transaction([
        this.prisma.venta.findMany({
          where,
          include: ventaInclude,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.venta.count({ where }),
        this.prisma.venta.groupBy({
          by: ['sunatEstado'],
          where,
          orderBy: { sunatEstado: 'asc' },
          _count: true,
        }),
        this.prisma.venta.aggregate({
          where: {
            ...where,
            sunatEstado: SunatEstado.aceptado,
          },
          _sum: { total: true },
        }),
      ]);

    const summaryByStatus = new Map<SunatEstado, number>(
      groupedSummary.map((item) => [
        item.sunatEstado,
        typeof item._count === 'number'
          ? item._count
          : typeof item._count === 'object' && item._count
            ? (item._count._all ?? 0)
            : 0,
      ]),
    );
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      data: comprobantes.map((v) => this.toVentaResponse(v)),
      meta: { page, limit, total, totalPages },
      summary: {
        aceptados: summaryByStatus.get(SunatEstado.aceptado) ?? 0,
        porEnviar:
          (summaryByStatus.get(SunatEstado.pendiente_envio) ?? 0) +
          (summaryByStatus.get(SunatEstado.enviando) ?? 0),
        observados: summaryByStatus.get(SunatEstado.observado) ?? 0,
        rechazados: summaryByStatus.get(SunatEstado.rechazado) ?? 0,
        errores:
          (summaryByStatus.get(SunatEstado.error_transitorio) ?? 0) +
          (summaryByStatus.get(SunatEstado.error_definitivo) ?? 0),
        montoAceptado: acceptedTotals._sum.total?.toString() ?? '0',
      },
    };
  }

  async findDeliveries(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindDeliveriesQueryDto,
  ) {
    const estado = query.estado ?? 'pendiente';
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const filters = this.buildDeliveriesFilters(empresaId, scope, query);
    const where: Prisma.VentaWhereInput = {
      ...filters.commonWhere,
      AND: [...filters.commonAnd, filters.stateWhere(estado)],
    };

    const [ventas, total, counts] = await Promise.all([
      this.prisma.venta.findMany({
        where,
        include: ventaInclude,
        orderBy: filters.orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.venta.count({ where }),
      this.buildDeliveryCounts(filters, query.mode),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      data: ventas.map((v) => this.toVentaResponse(v)),
      meta: { page, limit, total, totalPages, counts },
    };
  }

  async findDeliveryPrintables(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindDeliveriesQueryDto,
  ) {
    const filters = this.buildDeliveriesFilters(empresaId, scope, {
      ...query,
      mode: query.mode ?? 'courier',
    });
    const where: Prisma.VentaWhereInput = {
      ...filters.commonWhere,
      AND: [
        ...filters.commonAnd,
        filters.stateWhere('pendiente'),
        { envio: { isNot: null } },
      ],
    };
    const [rows, total] = await Promise.all([
      this.prisma.venta.findMany({
        where,
        select: {
          publicId: true,
          correlativo: true,
          cliente: { select: { nombre: true, razonSocial: true } },
        },
        orderBy: filters.orderBy,
        take: MAX_PRINTABLE_SALES,
      }),
      this.prisma.venta.count({ where }),
    ]);

    return {
      data: rows.map((row) => ({
        publicId: row.publicId,
        correlativo: row.correlativo,
        clienteNombre:
          row.cliente?.nombre?.trim() ||
          row.cliente?.razonSocial?.trim() ||
          'Cliente genérico',
      })),
      meta: { limit: MAX_PRINTABLE_SALES, total },
    };
  }

  private buildDeliveriesFilters(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindDeliveriesQueryDto,
  ): DeliveryFilters {
    const search = query.search?.trim();
    const branchId = resolveScopedBranchId(scope, query.sucursalId);
    const hasDateFilter = Boolean(
      query.period || query.dateFrom || query.dateTo,
    );
    const hasFechaEnvioFilter = Boolean(
      query.fechaEnvioDesde || query.fechaEnvioHasta,
    );
    let fechaEnvioRange: Prisma.DateTimeFilter | undefined;
    if (hasFechaEnvioFilter) {
      const desde = query.fechaEnvioDesde ?? query.fechaEnvioHasta!;
      const hasta = query.fechaEnvioHasta ?? query.fechaEnvioDesde!;
      if (desde > hasta) {
        throw new BadRequestException(
          'fechaEnvioDesde no puede ser posterior a fechaEnvioHasta',
        );
      }
      const fechaLimite = new Date(`${hasta}T00:00:00.000Z`);
      fechaLimite.setUTCDate(fechaLimite.getUTCDate() + 1);
      fechaEnvioRange = {
        gte: new Date(`${desde}T00:00:00.000Z`),
        lt: fechaLimite,
      };
    }

    const stateWhere = (
      requested: NonNullable<FindDeliveriesQueryDto['estado']>,
    ): Prisma.VentaWhereInput => {
      const localPending: Prisma.VentaWhereInput = {
        envio: null,
        recojoPosterior: true,
        estadoEntrega: {
          in: [VentaEntregaEstado.pendiente, VentaEntregaEstado.parcial],
        },
      };
      const logistics = (value: VentaEnvioEstadoLogistico) => ({
        envio: { is: { estadoLogistico: value } },
      });

      if (requested === 'por_preparar') {
        return {
          OR: [localPending, logistics(VentaEnvioEstadoLogistico.POR_PREPARAR)],
        };
      }
      if (requested === 'por_despachar') {
        return logistics(VentaEnvioEstadoLogistico.POR_DESPACHAR);
      }
      if (requested === 'en_transito') {
        return logistics(VentaEnvioEstadoLogistico.EN_TRANSITO);
      }
      if (requested === 'incidencia') {
        return logistics(VentaEnvioEstadoLogistico.INCIDENCIA);
      }
      if (requested === 'enviado') {
        return {
          envio: {
            is: {
              estadoLogistico: {
                in: [
                  VentaEnvioEstadoLogistico.EN_TRANSITO,
                  VentaEnvioEstadoLogistico.ENTREGADO,
                  VentaEnvioEstadoLogistico.INCIDENCIA,
                ],
              },
            },
          },
        };
      }
      if (requested === 'entregada') {
        return {
          OR: [
            {
              envio: { is: { metodoEnvio: 'RECOJO' } },
              estadoEntrega: VentaEntregaEstado.entregada,
            },
            {
              envio: null,
              recojoPosterior: true,
              estadoEntrega: VentaEntregaEstado.entregada,
            },
            logistics(VentaEnvioEstadoLogistico.ENTREGADO),
          ],
        };
      }
      return {
        OR: [
          localPending,
          logistics(VentaEnvioEstadoLogistico.POR_PREPARAR),
          logistics(VentaEnvioEstadoLogistico.POR_DESPACHAR),
        ],
      };
    };

    const modeWhere: Prisma.VentaWhereInput =
      query.mode === 'pickup'
        ? {
            OR: [
              { envio: { is: { metodoEnvio: 'RECOJO' } } },
              { recojoPosterior: true, envio: null },
            ],
          }
        : query.mode === 'courier'
          ? {
              envio: {
                is: {
                  OR: [
                    { metodoEnvio: null },
                    { metodoEnvio: { not: 'RECOJO' } },
                  ],
                },
              },
            }
          : {
              OR: [{ recojoPosterior: true }, { envio: { isNot: null } }],
            };
    const readyWhere: Prisma.VentaWhereInput = {
      OR: [
        { envio: { is: { estado: VentaEnvioEstado.recibido } } },
        { envio: null, recojoPosterior: true },
      ],
    };
    const servicioWhere: Prisma.VentaWhereInput | null = query.servicio
      ? query.servicio === 'SHALOM' ||
        query.servicio === 'OLVA' ||
        query.servicio === 'MARVISUR'
        ? {
            envio: {
              is: {
                OR: [
                  { metodoEnvio: query.servicio },
                  { agencia: query.servicio },
                ],
              },
            },
          }
        : { envio: { is: { metodoEnvio: query.servicio } } }
      : null;
    const commonAnd: Prisma.VentaWhereInput[] = [
      modeWhere,
      readyWhere,
      ...(servicioWhere ? [servicioWhere] : []),
      ...(query.courier ? [{ envio: { is: { agencia: query.courier } } }] : []),
    ];

    const commonWhere: Prisma.VentaWhereInput = {
      empresaId,
      estado: { not: VentaEstado.anulada },
      AND: commonAnd,
      ...(hasDateFilter ? { createdAt: resolveHistoryDateRange(query) } : {}),
      ...(fechaEnvioRange
        ? { envio: { is: { fechaEnvio: fechaEnvioRange } } }
        : {}),
      ...(branchId ? { sucursalId: branchId } : {}),
      ...(scopedCreatorId(scope)
        ? { creadoPorId: scopedCreatorId(scope)! }
        : {}),
      ...(search
        ? {
            OR: [
              { codigoInterno: { contains: search, mode: 'insensitive' } },
              { correlativo: { contains: search, mode: 'insensitive' } },
              {
                cliente: {
                  nombre: { contains: search, mode: 'insensitive' },
                },
              },
              {
                cliente: {
                  razonSocial: { contains: search, mode: 'insensitive' },
                },
              },
              { cliente: { numeroDocumento: { contains: search } } },
            ],
          }
        : {}),
    };

    return {
      commonWhere,
      commonAnd,
      modeWhere,
      readyWhere,
      stateWhere,
      orderBy: hasFechaEnvioFilter
        ? [{ envio: { fechaEnvio: 'asc' } }, { createdAt: 'desc' }]
        : [{ createdAt: 'desc' }],
    };
  }

  private async buildDeliveryCounts(
    filters: DeliveryFilters,
    mode?: 'pickup' | 'courier',
  ) {
    const counts = {
      todos: 0,
      shalom: 0,
      olva: 0,
      marvisur: 0,
      motorizado: 0,
      domicilio: 0,
      recojo: 0,
    };
    if (!mode) return counts;

    const pendingWhere: Prisma.VentaWhereInput = {
      ...filters.commonWhere,
      AND: [
        filters.modeWhere,
        filters.readyWhere,
        filters.stateWhere('pendiente'),
      ],
    };

    if (mode === 'pickup') {
      counts.recojo = await this.prisma.venta.count({ where: pendingWhere });
      return counts;
    }

    const grouped = await this.prisma.ventaEnvio.groupBy({
      by: ['metodoEnvio', 'agencia'],
      where: {
        estado: VentaEnvioEstado.recibido,
        venta: pendingWhere,
      },
      _count: { _all: true },
    });

    for (const row of grouped) {
      const total = row._count._all;
      const metodo = (row.metodoEnvio ?? '').toUpperCase();
      const agencia = (row.agencia ?? '').toUpperCase();
      counts.todos += total;
      if (metodo === 'MOTORIZADO') counts.motorizado += total;
      else if (metodo === 'DOMICILIO') counts.domicilio += total;
      else if (metodo === 'SHALOM' || agencia === 'SHALOM') {
        counts.shalom += total;
      } else if (metodo === 'OLVA' || agencia === 'OLVA') {
        counts.olva += total;
      } else if (metodo === 'MARVISUR' || agencia === 'MARVISUR') {
        counts.marvisur += total;
      }
    }

    return counts;
  }

  async deliverSale(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    dto: DeliverSaleDto,
  ) {
    if (!dto.detalles.length) {
      throw new BadRequestException('Seleccione al menos un producto');
    }

    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: { detalles: true, envio: true },
    });

    if (!venta) {
      throw new NotFoundException('Venta no encontrada');
    }

    if (venta.estado === VentaEstado.anulada) {
      throw new BadRequestException('No se puede entregar una venta anulada');
    }

    if (!venta.recojoPosterior) {
      throw new BadRequestException('La venta no esta marcada para recojo');
    }

    if (venta.envio && venta.envio.metodoEnvio !== 'RECOJO') {
      throw new BadRequestException(
        'La venta tiene un envio por courier; use el despacho al courier',
      );
    }

    if (venta.estadoEntrega === VentaEntregaEstado.entregada) {
      throw new BadRequestException('La venta ya fue entregada');
    }

    const detailMap = new Map(venta.detalles.map((d) => [d.id.toString(), d]));
    const requested = new Map<string, number>();

    for (const item of dto.detalles) {
      requested.set(
        item.ventaDetalleId,
        (requested.get(item.ventaDetalleId) ?? 0) + item.cantidad,
      );
    }

    for (const [detalleId, cantidad] of requested) {
      const detail = detailMap.get(detalleId);
      if (!detail) {
        throw new BadRequestException('Producto de venta invalido');
      }

      const pendiente = detail.cantidad - detail.cantidadEntregada;
      if (cantidad > pendiente) {
        throw new BadRequestException(
          'La cantidad a entregar supera el pendiente',
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const entrega = await tx.ventaEntrega.create({
        data: {
          ventaId: venta.id,
          entregadoPorId: scope.userId,
          tipo: VentaEntregaTipo.CLIENTE,
          retiranteDni: dto.retiranteDni?.trim() || null,
          retiranteNombre: dto.retiranteNombre?.trim() || null,
          notas: dto.notas?.trim() || null,
          detalles: {
            create: Array.from(requested.entries()).map(
              ([ventaDetalleId, cantidad]) => ({
                ventaDetalleId: BigInt(ventaDetalleId),
                cantidad,
              }),
            ),
          },
        },
      });

      for (const [ventaDetalleId, cantidad] of requested) {
        await tx.ventaDetalle.update({
          where: { id: BigInt(ventaDetalleId) },
          data: { cantidadEntregada: { increment: cantidad } },
        });
      }

      const detalles = await tx.ventaDetalle.findMany({
        where: { ventaId: venta.id },
        select: { cantidad: true, cantidadEntregada: true },
      });
      const totalPendiente = detalles.reduce(
        (sum, d) => sum + Math.max(0, d.cantidad - d.cantidadEntregada),
        0,
      );

      await tx.venta.update({
        where: { id: venta.id },
        data: {
          estadoEntrega:
            totalPendiente === 0
              ? VentaEntregaEstado.entregada
              : VentaEntregaEstado.parcial,
        },
      });

      return entrega;
    });

    return {
      entrega: { publicId: updated.publicId },
      venta: await this.findOne(empresaId, scope, publicId),
    };
  }

  // ── Find One Sale ──────────────────────────────────────────────────

  async dispatchToCourier(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    dto: DispatchToCourierDto,
  ) {
    const entrega = await this.dispatchCourierEntrega({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      detalles: dto.detalles,
      actorId: scope.userId,
      numeroConstancia: dto.numeroConstancia,
      notas: dto.notas,
    });

    return {
      entrega: { publicId: entrega.publicId },
      venta: await this.findOne(empresaId, scope, publicId),
    };
  }

  /**
   * Despacha automaticamente un envio ya registrado en Shalom.
   * Idempotente: si el envio ya salio de pendiente no hace nada.
   */
  async dispatchShalomEnvio(
    empresaId: bigint,
    publicId: string,
    options: { orden: string; actorId?: bigint | null },
  ) {
    const venta = await this.prisma.venta.findFirst({
      where: { empresaId, publicId },
      include: { envio: true, detalles: true },
    });
    if (!venta?.envio) return null;

    const yaDespachado =
      venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.EN_TRANSITO ||
      venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.ENTREGADO ||
      venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.INCIDENCIA;

    if (yaDespachado) return null;

    // Si la guia ya genero una entrega (registro aplicado dos veces), se reutiliza.
    const entregaExistente = await this.prisma.ventaEntrega.findFirst({
      where: {
        ventaId: venta.id,
        tipo: VentaEntregaTipo.COURIER,
        numeroConstancia: options.orden,
      },
    });
    if (entregaExistente) {
      return { entregaPublicId: entregaExistente.publicId };
    }

    const detalles = venta.detalles
      .map((detail) => ({
        ventaDetalleId: detail.id.toString(),
        cantidad: Math.max(0, detail.cantidad - detail.cantidadEntregada),
      }))
      .filter((item) => item.cantidad > 0);

    if (!detalles.length) return null;

    const entrega = await this.dispatchCourierEntrega({
      where: { empresaId, publicId },
      detalles,
      actorId: options.actorId ?? null,
      numeroConstancia: options.orden,
      notas: 'Despacho automatico por registro en Shalom',
    });

    return { entregaPublicId: entrega.publicId };
  }

  /**
   * Deshace el despacho automatico de una guia Shalom anulada o vencida antes
   * de ser recepcionada en la agencia. Devuelve los productos a pendiente y
   * elimina la entrega creada al registrar la guia.
   */
  async revertShalomDispatch(
    empresaId: bigint,
    publicId: string,
    options: { orden?: string | null } = {},
  ) {
    const venta = await this.prisma.venta.findFirst({
      where: { empresaId, publicId },
      include: { envio: true, detalles: true },
    });
    if (!venta?.envio) return null;
    if (venta.envio.estadoLogistico !== VentaEnvioEstadoLogistico.EN_TRANSITO) {
      return null;
    }

    const entrega = await this.prisma.ventaEntrega.findFirst({
      where: {
        ventaId: venta.id,
        tipo: VentaEntregaTipo.COURIER,
        ...(options.orden ? { numeroConstancia: options.orden } : {}),
      },
      include: { detalles: true },
    });

    await this.prisma.$transaction(async (tx) => {
      if (entrega) {
        for (const detalle of entrega.detalles) {
          await tx.ventaDetalle.update({
            where: { id: detalle.ventaDetalleId },
            data: { cantidadEntregada: { decrement: detalle.cantidad } },
          });
        }
        await tx.ventaEntrega.delete({ where: { id: entrega.id } });
      }

      const detalles = await tx.ventaDetalle.findMany({
        where: { ventaId: venta.id },
        select: { cantidad: true, cantidadEntregada: true },
      });
      const totalPendiente = detalles.reduce(
        (sum, detail) =>
          sum + Math.max(0, detail.cantidad - detail.cantidadEntregada),
        0,
      );
      const totalEntregado = detalles.reduce(
        (sum, detail) => sum + detail.cantidadEntregada,
        0,
      );

      await tx.venta.update({
        where: { id: venta.id },
        data: {
          estadoEntrega:
            totalPendiente === 0
              ? VentaEntregaEstado.entregada
              : totalEntregado > 0
                ? VentaEntregaEstado.parcial
                : VentaEntregaEstado.pendiente,
        },
      });

      await tx.ventaEnvio.update({
        where: { id: venta.envio!.id },
        data: {
          estadoLogistico: VentaEnvioEstadoLogistico.POR_DESPACHAR,
          despachadoAt: null,
        },
      });

      await tx.ventaEnvioHistorial.create({
        data: {
          ventaEnvioId: venta.envio!.id,
          estadoAnterior: VentaEnvioEstadoLogistico.EN_TRANSITO,
          estadoNuevo: VentaEnvioEstadoLogistico.POR_DESPACHAR,
          detalle:
            'Despacho revertido: la guia Shalom se anulo antes de llevarla a la agencia',
        },
      });
    });

    return { reverted: true };
  }

  /**
   * Transaccion de despacho al courier compartida por el endpoint HTTP y por
   * el registro automatico de Shalom (donde no siempre hay usuario).
   */
  private async dispatchCourierEntrega(input: {
    where: Prisma.VentaWhereInput;
    detalles: Array<{ ventaDetalleId: string; cantidad: number }>;
    actorId: bigint | null;
    numeroConstancia?: string | null;
    notas?: string | null;
  }) {
    if (!input.detalles.length) {
      throw new BadRequestException('Seleccione al menos un producto');
    }

    const now = new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const venta = await tx.venta.findFirst({
          where: input.where,
          include: { detalles: true, envio: true },
        });
        if (!venta) throw new NotFoundException('Venta no encontrada');
        if (venta.estado === VentaEstado.anulada) {
          throw new BadRequestException(
            'No se puede despachar una venta anulada',
          );
        }
        if (!venta.envio || venta.envio.estado !== VentaEnvioEstado.recibido) {
          throw new BadRequestException(
            'El cliente debe completar los datos de envio antes del despacho',
          );
        }
        const esDomicilio =
          getEnvioMetodo(venta.envio.metodoEnvio)?.tipo === 'domicilio';
        if (
          !esDomicilio &&
          (!venta.envio.agencia || !venta.envio.agenciaExternalId)
        ) {
          throw new BadRequestException(
            'El envio no tiene una agencia courier valida',
          );
        }
        if (
          venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.ENTREGADO ||
          venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.INCIDENCIA
        ) {
          throw new BadRequestException(
            venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.ENTREGADO
              ? 'El envio ya fue entregado'
              : 'Resuelva la incidencia antes de continuar el despacho',
          );
        }

        const detailMap = new Map(
          venta.detalles.map((detail) => [detail.id.toString(), detail]),
        );
        const requested = new Map<string, number>();
        for (const item of input.detalles) {
          requested.set(
            item.ventaDetalleId,
            (requested.get(item.ventaDetalleId) ?? 0) + item.cantidad,
          );
        }
        for (const [detalleId, cantidad] of requested) {
          const detail = detailMap.get(detalleId);
          if (!detail) {
            throw new BadRequestException('Producto de venta invalido');
          }
          const pendiente = detail.cantidad - detail.cantidadEntregada;
          if (cantidad > pendiente) {
            throw new BadRequestException(
              'La cantidad a despachar supera el pendiente',
            );
          }
        }

        const entrega = await tx.ventaEntrega.create({
          data: {
            ventaId: venta.id,
            entregadoPorId: input.actorId ?? null,
            tipo: VentaEntregaTipo.COURIER,
            numeroConstancia: input.numeroConstancia?.trim() || null,
            notas: input.notas?.trim() || null,
            detalles: {
              create: Array.from(requested.entries()).map(
                ([ventaDetalleId, cantidad]) => ({
                  ventaDetalleId: BigInt(ventaDetalleId),
                  cantidad,
                }),
              ),
            },
          },
        });

        for (const [ventaDetalleId, cantidad] of requested) {
          await tx.ventaDetalle.update({
            where: { id: BigInt(ventaDetalleId) },
            data: { cantidadEntregada: { increment: cantidad } },
          });
        }

        const detalles = await tx.ventaDetalle.findMany({
          where: { ventaId: venta.id },
          select: { cantidad: true, cantidadEntregada: true },
        });
        const totalPendiente = detalles.reduce(
          (sum, detail) =>
            sum + Math.max(0, detail.cantidad - detail.cantidadEntregada),
          0,
        );

        await tx.venta.update({
          where: { id: venta.id },
          data: {
            estadoEntrega:
              totalPendiente === 0
                ? VentaEntregaEstado.entregada
                : VentaEntregaEstado.parcial,
          },
        });
        await tx.ventaEnvio.update({
          where: { id: venta.envio.id },
          data: {
            estadoLogistico: VentaEnvioEstadoLogistico.EN_TRANSITO,
            despachadoAt: venta.envio.despachadoAt ?? now,
          },
        });
        await tx.ventaEnvioHistorial.create({
          data: {
            ventaEnvioId: venta.envio.id,
            estadoAnterior: venta.envio.estadoLogistico,
            estadoNuevo: VentaEnvioEstadoLogistico.EN_TRANSITO,
            detalle: input.notas?.trim() || 'Productos entregados al courier',
            usuarioId: input.actorId ?? null,
          },
        });

        return entrega;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async updateShippingStatus(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    dto: UpdateShippingStatusDto,
  ) {
    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: { envio: true, detalles: true },
    });
    if (!venta) throw new NotFoundException('Venta no encontrada');
    if (venta.estado === VentaEstado.anulada) {
      throw new BadRequestException('No se puede actualizar una venta anulada');
    }
    if (!venta.envio) {
      throw new BadRequestException('La venta no tiene un envio por courier');
    }
    if (venta.envio.estadoLogistico === VentaEnvioEstadoLogistico.INCIDENCIA) {
      throw new BadRequestException(
        'Resuelva la incidencia antes de actualizar el estado',
      );
    }

    const target = VentaEnvioEstadoLogistico[dto.estado];
    if (target === VentaEnvioEstadoLogistico.ENTREGADO) {
      if (
        venta.envio.estadoLogistico !== VentaEnvioEstadoLogistico.EN_TRANSITO
      ) {
        throw new BadRequestException(
          'Solo un envio en transito puede marcarse como entregado',
        );
      }
      const pendiente = venta.detalles.reduce(
        (sum, detail) =>
          sum + Math.max(0, detail.cantidad - detail.cantidadEntregada),
        0,
      );
      if (pendiente > 0) {
        throw new BadRequestException(
          'Despache todos los productos antes de confirmar la entrega final',
        );
      }
    } else if (
      venta.envio.estadoLogistico !== VentaEnvioEstadoLogistico.POR_DESPACHAR &&
      venta.envio.estadoLogistico !== VentaEnvioEstadoLogistico.EN_TRANSITO
    ) {
      throw new BadRequestException('Transicion de estado no permitida');
    }

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.ventaEnvio.update({
        where: { id: venta.envio.id },
        data: {
          estadoLogistico: target,
          ...(target === VentaEnvioEstadoLogistico.EN_TRANSITO
            ? { despachadoAt: venta.envio.despachadoAt ?? now }
            : { entregadoAt: now }),
        },
      }),
      this.prisma.ventaEnvioHistorial.create({
        data: {
          ventaEnvioId: venta.envio.id,
          estadoAnterior: venta.envio.estadoLogistico,
          estadoNuevo: target,
          detalle: dto.notas?.trim() || null,
          usuarioId: scope.userId,
        },
      }),
    ]);

    return this.findOne(empresaId, scope, publicId);
  }

  async createShippingIncident(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    dto: CreateShippingIncidentDto,
  ) {
    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: {
        envio: {
          include: {
            incidencias: {
              where: { estado: VentaEnvioIncidenciaEstado.ABIERTA },
            },
          },
        },
      },
    });
    if (!venta) throw new NotFoundException('Venta no encontrada');
    if (!venta.envio) {
      throw new BadRequestException('La venta no tiene un envio por courier');
    }
    if (venta.envio.incidencias.length > 0) {
      throw new ConflictException('El envio ya tiene una incidencia abierta');
    }
    if (
      venta.envio.estadoLogistico !== VentaEnvioEstadoLogistico.POR_DESPACHAR &&
      venta.envio.estadoLogistico !== VentaEnvioEstadoLogistico.EN_TRANSITO
    ) {
      throw new BadRequestException(
        'Solo se pueden registrar incidencias antes o durante el traslado',
      );
    }

    const incident = await this.prisma.$transaction(async (tx) => {
      const created = await tx.ventaEnvioIncidencia.create({
        data: {
          ventaEnvioId: venta.envio!.id,
          motivo: dto.motivo.trim(),
          descripcion: dto.descripcion.trim(),
          estadoAnterior: venta.envio!.estadoLogistico,
          creadaPorId: scope.userId,
        },
      });
      await tx.ventaEnvio.update({
        where: { id: venta.envio!.id },
        data: { estadoLogistico: VentaEnvioEstadoLogistico.INCIDENCIA },
      });
      await tx.ventaEnvioHistorial.create({
        data: {
          ventaEnvioId: venta.envio!.id,
          estadoAnterior: venta.envio!.estadoLogistico,
          estadoNuevo: VentaEnvioEstadoLogistico.INCIDENCIA,
          detalle: `${dto.motivo.trim()}: ${dto.descripcion.trim()}`,
          usuarioId: scope.userId,
        },
      });
      return created;
    });

    return {
      incidencia: { publicId: incident.publicId },
      venta: await this.findOne(empresaId, scope, publicId),
    };
  }

  async resolveShippingIncident(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    incidentPublicId: string,
    dto: ResolveShippingIncidentDto,
  ) {
    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: { envio: true },
    });
    if (!venta) throw new NotFoundException('Venta no encontrada');
    if (!venta.envio) {
      throw new BadRequestException('La venta no tiene un envio por courier');
    }
    const incident = await this.prisma.ventaEnvioIncidencia.findFirst({
      where: {
        publicId: incidentPublicId,
        ventaEnvioId: venta.envio.id,
        estado: VentaEnvioIncidenciaEstado.ABIERTA,
      },
    });
    if (!incident) {
      throw new NotFoundException('Incidencia abierta no encontrada');
    }

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.ventaEnvioIncidencia.update({
        where: { id: incident.id },
        data: {
          estado: VentaEnvioIncidenciaEstado.RESUELTA,
          solucion: dto.solucion.trim(),
          resueltaPorId: scope.userId,
          resueltaAt: now,
        },
      }),
      this.prisma.ventaEnvio.update({
        where: { id: venta.envio.id },
        data: { estadoLogistico: incident.estadoAnterior },
      }),
      this.prisma.ventaEnvioHistorial.create({
        data: {
          ventaEnvioId: venta.envio.id,
          estadoAnterior: VentaEnvioEstadoLogistico.INCIDENCIA,
          estadoNuevo: incident.estadoAnterior,
          detalle: `Incidencia resuelta: ${dto.solucion.trim()}`,
          usuarioId: scope.userId,
        },
      }),
    ]);

    return this.findOne(empresaId, scope, publicId);
  }

  async findOne(empresaId: bigint, scope: CommercialScope, publicId: string) {
    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: ventaInclude,
    });

    if (!venta) {
      throw new NotFoundException('Venta no encontrada');
    }

    return this.toVentaResponse(venta);
  }

  // ── Annul Sale ─────────────────────────────────────────────────────

  async annul(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
    dto: AnnulSaleDto,
  ) {
    const venta = await this.prisma.venta.findFirst({
      where: this.saleAccessWhere(empresaId, scope, publicId),
      include: {
        pagos: {
          include: {
            cajaMovimientos: { include: { cajaSesion: true } },
          },
        },
        cajaSesion: { select: { id: true, estado: true } },
      },
    });

    if (!venta) {
      throw new NotFoundException('Venta no encontrada');
    }

    if (venta.estado === VentaEstado.anulada) {
      throw new BadRequestException('La venta ya esta anulada');
    }

    if (isElectronicSaleType(venta.tipoComprobante)) {
      if (venta.billingEnvironment) {
        return this.billingVoidService.request(
          empresaId,
          publicId,
          dto.razon,
          dto.documentDelivered,
        );
      }
      return this.sunatBajaService.solicitarBajaVenta(
        empresaId,
        publicId,
        dto.razon,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const activePayments = venta.pagos.filter((p) => p.estado === 'activo');
      const originalMovements = activePayments.flatMap((payment) =>
        payment.cajaMovimientos.filter(
          (movement) =>
            movement.tipo === CajaMovimientoTipo.venta ||
            movement.tipo === CajaMovimientoTipo.cobranza,
        ),
      );
      if (
        originalMovements.some(
          (movement) => movement.cajaSesion.estado !== CajaSesionEstado.abierta,
        )
      ) {
        throw new BadRequestException(
          'No se puede anular una venta asociada a una caja cerrada',
        );
      }
      if (originalMovements.length > 0) {
        await tx.cajaMovimiento.createMany({
          data: originalMovements.map((movement) => ({
            empresaId,
            cajaSesionId: movement.cajaSesionId,
            ventaId: venta.id,
            ventaPagoId: movement.ventaPagoId,
            metodoPagoId: movement.metodoPagoId,
            tipo: CajaMovimientoTipo.anulacion_venta,
            monto: movement.monto.mul(-1),
            motivo: dto.razon,
            referencia: movement.referencia,
            creadoPorId: scope.userId,
          })),
        });
      }

      const anulled = await tx.venta.update({
        where: { id: venta.id },
        data: {
          estado: VentaEstado.anulada,
          anuladoAt: new Date(),
          anuladoRazon: dto.razon,
        },
        include: ventaInclude,
      });

      if (venta.sucursalId) {
        const detalles = await tx.ventaDetalle.findMany({
          where: { ventaId: venta.id },
        });

        for (const detalle of detalles) {
          if (!detalle.afectaStock) continue;

          await this.stockService.changeStock(tx, {
            empresaId,
            sucursalId: venta.sucursalId,
            productoVarianteId: detalle.productoVarianteId,
            delta: detalle.cantidad,
            tipo: StockMovimientoTipo.anulacion_venta,
            motivo: dto.razon,
            creadoPorId: scope.userId,
            referenciaTipo: 'venta',
            referenciaId: venta.id,
          });
        }
      }

      await tx.ventaPago.updateMany({
        where: { ventaId: venta.id },
        data: { estado: 'anulado' },
      });

      await tx.cuentaPorCobrar.updateMany({
        where: { ventaId: venta.id },
        data: {
          estado: CuentaPorCobrarEstado.anulada,
          saldoPendiente: new Prisma.Decimal(0),
        },
      });
      const account = await tx.cuentaPorCobrar.findUnique({
        where: { ventaId: venta.id },
        select: { id: true },
      });
      if (account) {
        await tx.cuentaPorCobrarCuota.updateMany({
          where: { cuentaPorCobrarId: account.id },
          data: {
            estado: 'anulada',
            saldo: new Prisma.Decimal(0),
          },
        });
      }

      return anulled;
    });

    return this.findOne(empresaId, scope, publicId);
  }

  // ── Find Products (existing) ───────────────────────────────────────

  async findProducts(
    empresaId: bigint,
    scope: CommercialScope,
    query: FindSaleProductsQueryDto,
  ) {
    const scopedBranchId = resolveScopedBranchId(scope, query.sucursalId);
    query.sucursalId = scopedBranchId?.toString();
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const search = query.search?.trim();
    const sucursalId = this.parseOptionalId(query.sucursalId, 'sucursalId');
    const categoriaId = this.parseOptionalId(query.categoriaId, 'categoriaId');
    const marcaId = this.parseOptionalId(query.marcaId, 'marcaId');
    const colorId = this.parseOptionalId(query.colorId, 'colorId');
    const tallaId = this.parseOptionalId(query.tallaId, 'tallaId');
    const variantWhere: Prisma.ProductoVarianteWhereInput = {
      activo: true,
      deletedAt: null,
      OR: [
        { producto: { controlaStock: false } },
        {
          inventarios: {
            some: {
              stockActual: { gt: 0 },
              ...(sucursalId ? { sucursalId } : {}),
            },
          },
        },
      ],
      ...(colorId
        ? {
            productoColor: {
              colorId,
              activo: true,
            },
          }
        : {
            productoColor: {
              activo: true,
            },
          }),
      ...(tallaId ? { tallaId } : {}),
    };
    const where: Prisma.ProductoWhereInput = {
      empresaId,
      activo: true,
      deletedAt: null,
      ...(categoriaId ? { categoriaId } : {}),
      ...(marcaId ? { marcaId } : {}),
      variantes: { some: variantWhere },
      ...(search
        ? {
            OR: [
              { nombre: { contains: search, mode: 'insensitive' } },
              { nombreKey: { contains: this.buildNameKey(search) } },
              { descripcion: { contains: search, mode: 'insensitive' } },
              { marca: { nombre: { contains: search, mode: 'insensitive' } } },
              {
                categoria: {
                  nombre: { contains: search, mode: 'insensitive' },
                },
              },
              {
                variantes: {
                  some: {
                    ...variantWhere,
                    OR: [
                      { sku: { contains: search, mode: 'insensitive' } },
                      {
                        codigoBarras: {
                          contains: search,
                          mode: 'insensitive',
                        },
                      },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [products, total] = await this.prisma.$transaction([
      this.prisma.producto.findMany({
        where,
        include: saleProductGroupInclude,
        orderBy: [{ nombre: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.producto.count({ where }),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      data: products.map((product) =>
        this.toSaleProductGroupResponse(product, sucursalId, colorId, tallaId),
      ),
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  private saleAccessWhere(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
  ): Prisma.VentaWhereInput {
    return {
      empresaId,
      publicId,
      ...(scope.branchId ? { sucursalId: scope.branchId } : {}),
      ...(scopedCreatorId(scope)
        ? { creadoPorId: scopedCreatorId(scope)! }
        : {}),
    };
  }

  // ── Private Helpers ────────────────────────────────────────────────

  private async generateInternalSaleCode(
    tx: Prisma.TransactionClient,
    empresaId: bigint,
    date: Date,
  ) {
    const anio = date.getUTCFullYear();
    const sequence = await tx.ventaCodigoInternoSecuencia.upsert({
      where: { empresaId_anio: { empresaId, anio } },
      create: { empresaId, anio, numeroActual: 1 },
      update: { numeroActual: { increment: 1 } },
      select: { numeroActual: true },
    });

    return `VTA-${anio}-${sequence.numeroActual.toString().padStart(6, '0')}`;
  }

  private async resolveSerie(
    empresaId: bigint,
    tipoComprobante: VentaTipoComprobante,
    sucursalId: bigint | null,
  ): Promise<SerieComprobante> {
    let serie: SerieComprobante | null = null;

    if (sucursalId) {
      serie = await this.prisma.serieComprobante.findFirst({
        where: {
          empresaId,
          tipoComprobante,
          activo: true,
          aplicaTodasSucursales: false,
          sucursales: { some: { sucursalId } },
        },
        orderBy: [{ esPrincipal: 'desc' }, { serie: 'asc' }],
      });
    }

    if (!serie) {
      serie = await this.prisma.serieComprobante.findFirst({
        where: {
          empresaId,
          tipoComprobante,
          esPrincipal: true,
          activo: true,
          aplicaTodasSucursales: true,
        },
        orderBy: [{ serie: 'asc' }],
      });
    }

    if (!serie) {
      serie = await this.prisma.serieComprobante.findFirst({
        where: {
          empresaId,
          tipoComprobante,
          activo: true,
          aplicaTodasSucursales: true,
        },
        orderBy: [{ serie: 'asc' }],
      });
    }

    if (!serie) {
      throw new NotFoundException(
        `No se encontro serie activa para ${tipoComprobante}`,
      );
    }

    return serie;
  }

  private async resolveSerieSucursalIds(
    empresaId: bigint,
    aplicaTodasSucursales: boolean,
    sucursalIds: string[],
  ) {
    if (aplicaTodasSucursales) {
      return [];
    }

    const normalizedIds = [...new Set(sucursalIds.map((id) => id.trim()))];

    if (normalizedIds.length === 0) {
      throw new BadRequestException('Debes seleccionar al menos una sucursal');
    }

    for (const id of normalizedIds) {
      if (!/^\d+$/.test(id)) {
        throw new BadRequestException('sucursalIds contiene un id invalido');
      }
    }

    const ids = normalizedIds.map((id) => BigInt(id));
    const count = await this.prisma.sucursal.count({
      where: { id: { in: ids }, empresaId, tipo: SucursalTipo.tienda },
    });

    if (count !== ids.length) {
      throw new NotFoundException(
        'Una o mas sucursales no fueron encontradas o no son tipo tienda',
      );
    }

    return ids;
  }

  private async ensureSerieScopeAvailable(params: {
    empresaId: bigint;
    tipoComprobante: VentaTipoComprobante;
    aplicaTodasSucursales: boolean;
    sucursalIds: bigint[];
    activo: boolean;
    excludeSerieId?: bigint;
  }) {
    if (!params.activo) {
      return;
    }

    const idFilter = params.excludeSerieId
      ? { not: params.excludeSerieId }
      : undefined;

    if (params.aplicaTodasSucursales) {
      const activeSerie = await this.prisma.serieComprobante.findFirst({
        where: {
          id: idFilter,
          empresaId: params.empresaId,
          tipoComprobante: params.tipoComprobante,
          activo: true,
        },
      });

      if (activeSerie) {
        throw new ConflictException(
          'Ya existe una serie activa para este tipo de comprobante',
        );
      }

      return;
    }

    const globalSerie = await this.prisma.serieComprobante.findFirst({
      where: {
        id: idFilter,
        empresaId: params.empresaId,
        tipoComprobante: params.tipoComprobante,
        activo: true,
        aplicaTodasSucursales: true,
      },
    });

    if (globalSerie) {
      throw new ConflictException(
        'Ya existe una serie global activa para este tipo de comprobante',
      );
    }

    const conflictingAssignment =
      await this.prisma.serieComprobanteSucursal.findFirst({
        where: {
          empresaId: params.empresaId,
          sucursalId: { in: params.sucursalIds },
          serieComprobante: {
            id: idFilter,
            tipoComprobante: params.tipoComprobante,
            activo: true,
          },
        },
        include: {
          sucursal: { select: { nombre: true } },
          serieComprobante: { select: { serie: true } },
        },
      });

    if (conflictingAssignment) {
      throw new ConflictException(
        `La sucursal ${conflictingAssignment.sucursal.nombre} ya tiene la serie ${conflictingAssignment.serieComprobante.serie} activa para este tipo de comprobante`,
      );
    }
  }

  private async validateSunatSalePrerequisites(empresaId: bigint) {
    const config = await this.prisma.sunatConfig.findUnique({
      where: { empresaId },
      include: { empresa: { select: { planCodigo: true } } },
    });

    if (!config?.activo) {
      throw new BadRequestException(
        'Activa la configuracion SUNAT de la empresa antes de emitir factura o boleta',
      );
    }

    assertSunatEnvironmentAllowed(config.empresa.planCodigo, config.ambiente);

    if (
      !config.usuarioSolEncrypted ||
      !config.claveSolEncrypted ||
      !config.certificadoR2Key ||
      !config.certificadoPasswordEncrypted
    ) {
      throw new BadRequestException(
        'Configura Usuario SOL, Clave SOL y certificado SUNAT antes de emitir',
      );
    }

    const billEndpoint = await this.prisma.sunatEndpointConfig.findUnique({
      where: {
        ambiente_codigo: {
          ambiente: config.ambiente,
          codigo: 'BILL_SERVICE',
        },
      },
      select: { activo: true },
    });

    if (!billEndpoint?.activo) {
      throw new BadRequestException(
        'No hay endpoint global BILL_SERVICE activo para el ambiente SUNAT',
      );
    }
  }

  private async getBillingContext(empresaId: bigint) {
    const company = await this.prisma.empresa.findUnique({
      where: { id: empresaId },
      select: {
        billingMicroserviceEnabled: true,
        billingIntegration: {
          select: { environment: true, status: true },
        },
      },
    });
    const enabled = company?.billingMicroserviceEnabled === true;
    if (enabled && company?.billingIntegration?.status !== 'READY') {
      throw new BadRequestException(
        'La integracion con Nuvex Billing no esta lista',
      );
    }
    return {
      enabled,
      environment:
        company?.billingIntegration?.environment ?? BillingEnvironment.BETA,
    };
  }

  private async validateBillingSalePrerequisites(
    empresaId: bigint,
    environment: BillingEnvironment,
    serieComprobanteId: bigint,
    sucursalId: bigint | null,
  ) {
    if (!sucursalId) {
      throw new BadRequestException(
        'Selecciona una sucursal para emitir el comprobante',
      );
    }
    const [integration, establishment, series] = await Promise.all([
      this.prisma.billingIntegration.findUnique({ where: { empresaId } }),
      this.prisma.billingEstablishmentMapping.findUnique({
        where: { sucursalId_environment: { sucursalId, environment } },
      }),
      this.prisma.billingSeriesMapping.findUnique({
        where: {
          serieComprobanteId_environment: {
            serieComprobanteId,
            environment,
          },
        },
      }),
    ]);
    const hasKey =
      environment === BillingEnvironment.BETA
        ? integration?.betaApiKeyEncrypted
        : integration?.productionApiKeyEncrypted;
    if (!integration || integration.status !== 'READY' || !hasKey) {
      throw new BadRequestException(
        `Configura Nuvex Billing para el ambiente ${environment}`,
      );
    }
    if (!establishment) {
      throw new BadRequestException(
        'La sucursal no esta sincronizada con Nuvex Billing',
      );
    }
    if (!series) {
      throw new BadRequestException(
        'La serie no esta sincronizada con Nuvex Billing',
      );
    }
  }

  private validateSaleCustomerRequirements(
    tipoComprobante: VentaTipoComprobante,
    cliente: {
      tipoDocumento: ClienteTipoDocumento;
      numeroDocumento: string | null;
      razonSocial?: string | null;
    } | null,
    total: Prisma.Decimal,
  ) {
    if (
      tipoComprobante === VentaTipoComprobante.factura &&
      (!cliente ||
        cliente.tipoDocumento !== ClienteTipoDocumento.ruc ||
        !cliente.numeroDocumento ||
        cliente.numeroDocumento.length !== 11 ||
        !cliente.razonSocial?.trim())
    ) {
      throw new BadRequestException(
        'Para emitir factura el cliente debe tener RUC de 11 digitos y razon social',
      );
    }

    if (
      tipoComprobante === VentaTipoComprobante.boleta &&
      total.gt(700) &&
      (!cliente ||
        !cliente.numeroDocumento ||
        !(
          (cliente.tipoDocumento === ClienteTipoDocumento.dni &&
            /^\d{8}$/.test(cliente.numeroDocumento)) ||
          (cliente.tipoDocumento === ClienteTipoDocumento.ruc &&
            /^\d{11}$/.test(cliente.numeroDocumento))
        ))
    ) {
      throw new BadRequestException(
        'Para emitir boleta mayor a S/700 el cliente debe tener DNI o RUC valido',
      );
    }
  }

  private validateElectronicSerie(
    tipoComprobante: VentaTipoComprobante,
    serie: string,
  ) {
    const normalized = serie.trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(normalized)) {
      throw new BadRequestException(
        'La serie debe tener exactamente 4 caracteres alfanumericos',
      );
    }

    if (
      (tipoComprobante === VentaTipoComprobante.factura ||
        tipoComprobante === VentaTipoComprobante.nota_credito_factura ||
        tipoComprobante === VentaTipoComprobante.nota_debito_factura) &&
      !normalized.startsWith('F')
    ) {
      throw new BadRequestException(
        'La serie de factura o nota de credito debe iniciar con F',
      );
    }

    if (
      (tipoComprobante === VentaTipoComprobante.boleta ||
        tipoComprobante === VentaTipoComprobante.nota_credito_boleta ||
        tipoComprobante === VentaTipoComprobante.nota_debito_boleta) &&
      !normalized.startsWith('B')
    ) {
      throw new BadRequestException(
        'La serie de boleta o nota de credito debe iniciar con B',
      );
    }

    if (
      tipoComprobante === VentaTipoComprobante.guia_remision &&
      !/^T\d{3}$/.test(normalized)
    ) {
      throw new BadRequestException('La serie de guia debe tener formato T###');
    }
  }

  private toSerieResponse(
    serie: Prisma.SerieComprobanteGetPayload<{
      include: {
        sucursales: {
          include: {
            sucursal: { select: { id: true; nombre: true } };
          };
        };
      };
    }>,
  ) {
    return {
      id: serie.id.toString(),
      tipoComprobante: serie.tipoComprobante,
      serie: serie.serie,
      numeroActual: serie.numeroActual,
      esPrincipal: serie.esPrincipal,
      aplicaTodasSucursales: serie.aplicaTodasSucursales,
      sucursales: serie.sucursales.map((assignment) => ({
        id: assignment.sucursal.id.toString(),
        nombre: assignment.sucursal.nombre,
      })),
      activo: serie.activo,
      createdAt: serie.createdAt.toISOString(),
    };
  }

  private async withBillingSeriesSync<T extends Record<string, unknown>>(
    empresaId: bigint,
    tipoComprobante: VentaTipoComprobante,
    response: T,
  ) {
    if (
      tipoComprobante !== VentaTipoComprobante.boleta &&
      tipoComprobante !== VentaTipoComprobante.factura &&
      tipoComprobante !== VentaTipoComprobante.nota_credito_factura &&
      tipoComprobante !== VentaTipoComprobante.nota_credito_boleta &&
      tipoComprobante !== VentaTipoComprobante.nota_debito_factura &&
      tipoComprobante !== VentaTipoComprobante.nota_debito_boleta &&
      tipoComprobante !== VentaTipoComprobante.guia_remision
    ) {
      return response;
    }
    try {
      const billingSync =
        await this.billingIntegrationService.syncConfigured(empresaId);
      return { ...response, billingSync };
    } catch (error) {
      return {
        ...response,
        billingSync: {
          status: 'ERROR' as const,
          message:
            error instanceof Error
              ? error.message
              : 'No se pudo sincronizar Billing',
        },
      };
    }
  }

  private parseOptionalId(value: string | undefined, fieldName: string) {
    if (!value) {
      return null;
    }

    if (!/^\d+$/.test(String(value))) {
      throw new BadRequestException(`${fieldName} debe ser un id valido`);
    }

    return BigInt(value);
  }

  private validateCreditSchedule(
    dto: CreateSaleDto,
    expectedBalance: Prisma.Decimal,
  ) {
    if (!dto.credito?.cuotas.length) {
      throw new BadRequestException(
        'La venta al credito requiere al menos una cuota',
      );
    }

    const issueDate = new Date().toISOString().slice(0, 10);
    const sorted = [...dto.credito.cuotas].sort((a, b) => a.numero - b.numero);
    const installments = sorted.map((cuota, index) => {
      if (cuota.numero !== index + 1) {
        throw new BadRequestException(
          'Las cuotas deben estar numeradas consecutivamente desde 1',
        );
      }

      const dateKey = cuota.fechaVencimiento.slice(0, 10);
      if (dateKey <= issueDate) {
        throw new BadRequestException(
          'Las cuotas deben vencer despues de la fecha de emision',
        );
      }

      const monto = this.parseDecimalAmount(cuota.monto, 'monto de cuota');
      if (monto.lte(0)) {
        throw new BadRequestException(
          'El monto de cada cuota debe ser mayor a cero',
        );
      }

      return {
        numero: cuota.numero,
        monto,
        fechaVencimiento: new Date(`${dateKey}T00:00:00.000Z`),
      };
    });
    const scheduled = installments.reduce(
      (sum, cuota) => sum.add(cuota.monto),
      new Prisma.Decimal(0),
    );

    if (!scheduled.equals(expectedBalance)) {
      throw new BadRequestException(
        `La suma de cuotas (${scheduled.toFixed(2)}) no coincide con el saldo pendiente (${expectedBalance.toFixed(2)})`,
      );
    }

    return installments;
  }

  private parseDecimalAmount(value: string, fieldName: string) {
    try {
      const amount = new Prisma.Decimal(value);
      if (!amount.isFinite() || amount.lt(0)) {
        throw new Error('Invalid amount');
      }

      return amount;
    } catch {
      throw new BadRequestException(`${fieldName} debe ser un monto valido`);
    }
  }

  private cleanText(value: string) {
    return value.trim().replace(/\s+/g, ' ');
  }

  private buildNameKey(value: string) {
    return this.cleanText(value).toLowerCase();
  }

  private getDefaultPaginationLimit() {
    const defaultLimit = Number(
      this.configService.get<string>('PAGINATION_DEFAULT_LIMIT') ?? 12,
    );
    const maxLimit = Number(
      this.configService.get<string>('PAGINATION_MAX_LIMIT') ?? 100,
    );

    if (!Number.isInteger(defaultLimit) || defaultLimit <= 0) {
      return 12;
    }

    if (!Number.isInteger(maxLimit) || maxLimit <= 0) {
      return defaultLimit;
    }

    return Math.min(defaultLimit, maxLimit);
  }

  private toVentaResponse(venta: VentaWithRelations) {
    return {
      publicId: venta.publicId,
      codigoInterno: venta.codigoInterno,
      tipoComprobante: venta.tipoComprobante,
      serie: venta.serie,
      numero: venta.numero,
      correlativo: venta.correlativo,
      correlativoFiscal:
        venta.billingEnvironment && venta.numero < 1 ? null : venta.correlativo,
      estado: venta.estado,
      recojoPosterior: venta.recojoPosterior,
      recojoHasta: venta.recojoHasta?.toISOString() ?? null,
      fechaEntrega: venta.entregas[0]?.createdAt.toISOString() ?? null,
      estadoEntrega: venta.estadoEntrega,
      ultimaEntrega: venta.entregas[0]
        ? {
            tipo: venta.entregas[0].tipo,
            numeroConstancia: venta.entregas[0].numeroConstancia,
            notas: venta.entregas[0].notas,
            createdAt: venta.entregas[0].createdAt.toISOString(),
          }
        : null,
      envio: venta.envio
        ? {
            codigo: venta.envio.codigoPublico,
            estado: venta.envio.estado,
            estadoLogistico: venta.envio.estadoLogistico,
            nombreCompleto: venta.envio.nombreCompleto,
            dni: venta.envio.dni,
            tipoDocumento: venta.envio.tipoDocumento,
            celular: venta.envio.celular,
            agencia: venta.envio.agencia,
            agenciaExternalId: venta.envio.agenciaExternalId,
            agenciaNombre: venta.envio.agenciaNombre,
            agenciaDireccion: venta.envio.agenciaDireccion,
            agenciaDepartamento: venta.envio.agenciaDepartamento,
            agenciaProvincia: venta.envio.agenciaProvincia,
            agenciaDistrito: venta.envio.agenciaDistrito,
            agenciaUbigeo: venta.envio.agenciaUbigeo,
            agenciaLatitud: venta.envio.agenciaLatitud,
            agenciaLongitud: venta.envio.agenciaLongitud,
            metodoEnvio: venta.envio.metodoEnvio,
            direccionEntrega: venta.envio.direccionEntrega,
            referenciaEntrega: venta.envio.referenciaEntrega,
            fechaEnvio:
              venta.envio.fechaEnvio?.toISOString().slice(0, 10) ?? null,
            recibidoAt: venta.envio.recibidoAt?.toISOString() ?? null,
            despachadoAt: venta.envio.despachadoAt?.toISOString() ?? null,
            entregadoAt: venta.envio.entregadoAt?.toISOString() ?? null,
            shalomJobId: venta.envio.shalomJobId,
            shalomEstado: venta.envio.shalomEstado,
            shalomEstadoLabel: venta.envio.shalomEstadoLabel,
            shalomProgreso: venta.envio.shalomProgreso,
            shalomTimeline: venta.envio.shalomTimeline,
            shalomOrden: venta.envio.shalomOrden,
            shalomOrigen: venta.envio.shalomOrigen,
            shalomCodigo: venta.envio.shalomCodigo,
            shalomMonto: venta.envio.shalomMonto?.toString() ?? null,
            shalomError: venta.envio.shalomError,
            shalomRegistradoAt:
              venta.envio.shalomRegistradoAt?.toISOString() ?? null,
            incidencias: venta.envio.incidencias.map((incidencia) => ({
              publicId: incidencia.publicId,
              motivo: incidencia.motivo,
              descripcion: incidencia.descripcion,
              estado: incidencia.estado,
              solucion: incidencia.solucion,
              createdAt: incidencia.createdAt.toISOString(),
              resueltaAt: incidencia.resueltaAt?.toISOString() ?? null,
            })),
            historial: venta.envio.historial.map((item) => ({
              estadoAnterior: item.estadoAnterior,
              estadoNuevo: item.estadoNuevo,
              detalle: item.detalle,
              createdAt: item.createdAt.toISOString(),
            })),
          }
        : null,
      moneda: venta.moneda,
      formaPago: venta.formaPago,
      subtotal: venta.subtotal.toString(),
      descuentoTipo: venta.descuentoTipo,
      descuentoValor: venta.descuentoValor?.toString() ?? null,
      descuentoMonto: venta.descuentoMonto.toString(),
      igvPorcentaje: venta.igvPorcentaje.toString(),
      opGravadas: venta.opGravadas.toString(),
      opExoneradas: venta.opExoneradas.toString(),
      opInafectas: venta.opInafectas.toString(),
      igvMonto: venta.igvMonto.toString(),
      total: venta.total.toString(),
      sunat: {
        estado: venta.sunatEstado,
        codigo: venta.sunatCodigo,
        mensaje: venta.sunatMensaje,
        hash: venta.sunatHash,
        xmlDisponible:
          Boolean(venta.sunatXmlKey) ||
          venta.billingStatus === 'ACCEPTED' ||
          venta.billingStatus === 'ACCEPTED_WITH_OBSERVATIONS',
        cdrDisponible:
          Boolean(venta.sunatCdrKey) ||
          venta.billingStatus === 'ACCEPTED' ||
          venta.billingStatus === 'ACCEPTED_WITH_OBSERVATIONS',
        enviadoAt: venta.sunatEnviadoAt?.toISOString() ?? null,
        respondidoAt: venta.sunatRespondidoAt?.toISOString() ?? null,
      },
      billing: venta.billingEnvironment
        ? {
            documentId: venta.billingDocumentId,
            environment: venta.billingEnvironment,
            status: venta.billingStatus,
            observations: venta.billingSunatObservations,
            lastError: venta.billingLastError,
            attempts: venta.billingAttempts,
            updatedAt: venta.billingUpdatedAt?.toISOString() ?? null,
          }
        : null,
      sunatBaja: this.sunatBajaService.toPublicSunatBaja(venta),
      observaciones: venta.observaciones,
      anuladoAt: venta.anuladoAt?.toISOString() ?? null,
      anuladoRazon: venta.anuladoRazon,
      createdAt: venta.createdAt.toISOString(),
      sucursal: venta.sucursal
        ? {
            id: venta.sucursal.id.toString(),
            nombre: venta.sucursal.nombre,
          }
        : null,
      cliente: venta.cliente
        ? {
            id: venta.cliente.id.toString(),
            nombre: venta.cliente.nombre,
            tipoDocumento: venta.cliente.tipoDocumento,
            numeroDocumento: venta.cliente.numeroDocumento,
            telefono: venta.cliente.telefono,
          }
        : null,
      serieComprobante: {
        id: venta.serieComprobante.id.toString(),
        serie: venta.serieComprobante.serie,
        tipoComprobante: venta.serieComprobante.tipoComprobante,
      },
      cajaSesion: venta.cajaSesion
        ? {
            publicId: venta.cajaSesion.publicId,
            estado: venta.cajaSesion.estado,
            openedAt: venta.cajaSesion.openedAt.toISOString(),
            closedAt: venta.cajaSesion.closedAt?.toISOString() ?? null,
          }
        : null,
      creadoPor: venta.creadoPor
        ? {
            id: venta.creadoPor.id.toString(),
            nombre: venta.creadoPor.nombre,
            apellido: venta.creadoPor.apellido,
          }
        : null,
      detalles: venta.detalles.map((d) => {
        const pv = d.productoVariante;
        const image = pv.productoColor.imagenes[0];
        return {
          id: d.id.toString(),
          descripcion: d.descripcion,
          cantidad: d.cantidad,
          cantidadEntregada: d.cantidadEntregada,
          unidadMedidaCodigo: d.unidadMedidaCodigo,
          tipoAfectacionIgvCodigo: d.tipoAfectacionIgvCodigo,
          precioUnitario: d.precioUnitario.toString(),
          valorUnitario: d.valorUnitario.toString(),
          descuentoTipo: d.descuentoTipo,
          descuentoValor: d.descuentoValor?.toString() ?? null,
          descuentoMonto: d.descuentoMonto.toString(),
          valorVenta: d.valorVenta.toString(),
          igvMonto: d.igvMonto.toString(),
          subtotal: d.subtotal.toString(),
          total: d.total.toString(),
          productoVariante: {
            id: pv.id.toString(),
            sku: pv.sku,
            codigoBarras: pv.codigoBarras,
            producto: {
              id: pv.producto.id.toString(),
              publicId: pv.producto.publicId,
              nombre: pv.producto.nombre,
              tipo: pv.producto.tipo,
            },
            color: {
              id: pv.productoColor.color.id.toString(),
              nombre: pv.productoColor.color.nombre,
              hex: pv.productoColor.color.hex,
            },
            talla: {
              id: pv.talla.id.toString(),
              nombre: pv.talla.nombre,
            },
            imagen: image
              ? {
                  id: image.id.toString(),
                  urlOriginal: image.urlOriginal,
                  urlWebp: image.urlWebp,
                  urlThumbnail: image.urlThumbnail,
                }
              : null,
          },
        };
      }),
      pagos: venta.pagos.map((p) => ({
        id: p.id.toString(),
        publicId: p.publicId,
        origen: p.origen,
        monto: p.monto.toString(),
        montoRecibido: p.montoRecibido?.toString() ?? null,
        vuelto: p.vuelto.toString(),
        referencia: p.referencia,
        estado: p.estado,
        metodoPago: {
          id: p.metodoPago.id.toString(),
          nombre: p.metodoPago.nombre,
          nombreKey: p.metodoPago.nombreKey,
          codigo: p.metodoPago.codigo,
          esSistema: p.metodoPago.esSistema,
          permiteVuelto: p.metodoPago.permiteVuelto,
        },
      })),
      cuentaPorCobrar: venta.cuentaPorCobrar
        ? {
            publicId: venta.cuentaPorCobrar.publicId,
            totalVenta: venta.cuentaPorCobrar.totalVenta.toString(),
            adelanto: venta.cuentaPorCobrar.adelanto.toString(),
            saldoInicial: venta.cuentaPorCobrar.saldoInicial.toString(),
            saldoPendiente: venta.cuentaPorCobrar.saldoPendiente.toString(),
            saldoFavor: venta.cuentaPorCobrar.saldoFavor.toString(),
            estado: venta.cuentaPorCobrar.estado,
            vencida: venta.cuentaPorCobrar.cuotas.some(
              (cuota) =>
                cuota.saldo.gt(0) && cuota.fechaVencimiento < new Date(),
            ),
            cuotas: venta.cuentaPorCobrar.cuotas.map((cuota) => ({
              numero: cuota.numero,
              fechaVencimiento: cuota.fechaVencimiento
                .toISOString()
                .slice(0, 10),
              montoOriginal: cuota.montoOriginal.toString(),
              montoPagado: cuota.montoPagado.toString(),
              saldo: cuota.saldo.toString(),
              estado: cuota.estado,
              vencida: cuota.saldo.gt(0) && cuota.fechaVencimiento < new Date(),
            })),
          }
        : null,
    };
  }

  private toSaleProductGroupResponse(
    product: SaleProductGroup,
    sucursalId: bigint | null,
    colorId: bigint | null,
    tallaId: bigint | null,
  ) {
    const variants = product.variantes.filter(
      (variant) =>
        (!colorId || variant.productoColor.colorId === colorId) &&
        (!tallaId || variant.tallaId === tallaId) &&
        (product.controlaStock === false ||
          (sucursalId
            ? (variant.inventarios.find(
                (inventory) => inventory.sucursalId === sucursalId,
              )?.stockActual ?? 0) > 0
            : variant.inventarios.reduce(
                (total, inventory) => total + inventory.stockActual,
                0,
              ) > 0)),
    );
    const variantResponses = variants.map((variant) => {
      const image = variant.productoColor.imagenes[0];
      const stockTotal = variant.inventarios.reduce(
        (total, inventory) => total + inventory.stockActual,
        0,
      );
      const selectedInventory = sucursalId
        ? variant.inventarios.find(
            (inventory) => inventory.sucursalId === sucursalId,
          )
        : null;

      return {
        varianteId: variant.id.toString(),
        sku: variant.sku,
        codigoBarras: variant.codigoBarras,
        precioVenta: variant.precioVenta.toString(),
        precioMayorista: variant.precioMayorista?.toString() ?? null,
        stockTotal,
        stockSucursal: sucursalId
          ? (selectedInventory?.stockActual ?? 0)
          : null,
        imagen: image
          ? {
              id: image.id.toString(),
              urlOriginal: image.urlOriginal,
              urlWebp: image.urlWebp,
              urlThumbnail: image.urlThumbnail,
            }
          : null,
        color: {
          id: variant.productoColor.color.id.toString(),
          nombre: variant.productoColor.color.nombre,
          hex: variant.productoColor.color.hex,
        },
        talla: {
          id: variant.talla.id.toString(),
          nombre: variant.talla.nombre,
        },
      };
    });
    const prices = variantResponses.map((variant) =>
      Number(variant.precioVenta),
    );
    const representativeImage = variantResponses.find(
      (variant) => variant.imagen,
    )?.imagen;

    return {
      productoId: product.id.toString(),
      empresaId: product.empresaId.toString(),
      nombre: product.nombre,
      tipo: product.tipo,
      descripcion: product.descripcion,
      controlaStock: product.controlaStock,
      precioMinimo: Math.min(...prices).toFixed(2),
      precioMaximo: Math.max(...prices).toFixed(2),
      stockTotal: variantResponses.reduce(
        (total, variant) => total + variant.stockTotal,
        0,
      ),
      stockSucursal: sucursalId
        ? variantResponses.reduce(
            (total, variant) => total + (variant.stockSucursal ?? 0),
            0,
          )
        : null,
      imagen: representativeImage ?? null,
      cantidadVariantes: variantResponses.length,
      variantes: variantResponses,
      marca: product.marca
        ? {
            id: product.marca.id.toString(),
            nombre: product.marca.nombre,
          }
        : null,
      categoria: product.categoria
        ? {
            id: product.categoria.id.toString(),
            nombre: product.categoria.nombre,
          }
        : null,
      unidadMedida: {
        codigo: product.unidadMedida.codigo,
        descripcion: product.unidadMedida.descripcion,
      },
      tipoAfectacionIgv: {
        codigo: product.tipoAfectacionIgv.codigo,
        descripcion: product.tipoAfectacionIgv.descripcion,
      },
    };
  }
}
