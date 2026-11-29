import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GastoEstado, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ResponseCacheService } from '../../common/cache/response-cache.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { FindExpensesQueryDto } from './dto/find-expenses-query.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { UpdateExpenseStatusDto } from './dto/update-expense-status.dto';

const gastoInclude = {
  categoriaGasto: { select: { id: true, nombre: true, color: true } },
  sucursal: { select: { id: true, nombre: true } },
  registradoPor: { select: { id: true, nombre: true, apellido: true } },
  aprobadoPor: { select: { id: true, nombre: true, apellido: true } },
} satisfies Prisma.GastoInclude;

type GastoWithRelations = Prisma.GastoGetPayload<{
  include: typeof gastoInclude;
}>;

@Injectable()
export class ExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly cache: ResponseCacheService,
  ) {}

  async findAll(empresaId: bigint, query: FindExpensesQueryDto) {
    return this.cache.getOrSet(
      this.cache.key(this.cachePrefix(empresaId), query),
      30_000,
      () => this.findAllUncached(empresaId, query),
    );
  }

  private async findAllUncached(
    empresaId: bigint,
    query: FindExpensesQueryDto,
  ) {
    const now = new Date();
    const month = query.month ?? now.getMonth() + 1;
    const year = query.year ?? now.getFullYear();
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const search = query.search?.trim();
    const where: Prisma.GastoWhereInput = {
      empresaId,
      deletedAt: null,
      fecha: { gte: start, lt: end },
      ...(query.categoriaGastoId
        ? { categoriaGastoId: BigInt(query.categoriaGastoId) }
        : {}),
      ...(query.estado ? { estado: query.estado } : {}),
      ...(query.sucursalId ? { sucursalId: BigInt(query.sucursalId) } : {}),
      ...(search
        ? { descripcion: { contains: search, mode: 'insensitive' } }
        : {}),
    };

    const monthWhere: Prisma.GastoWhereInput = {
      empresaId,
      deletedAt: null,
      fecha: { gte: start, lt: end },
      NOT: { estado: GastoEstado.rechazado },
    };

    const [gastos, total, totalMesAgg, pendientes, presupuestoAgg, topGroup] =
      await this.prisma.$transaction([
        this.prisma.gasto.findMany({
          where,
          include: gastoInclude,
          orderBy: [{ fecha: 'desc' }, { createdAt: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.gasto.count({ where }),
        this.prisma.gasto.aggregate({
          where: monthWhere,
          _sum: { monto: true },
        }),
        this.prisma.gasto.count({
          where: {
            empresaId,
            deletedAt: null,
            fecha: { gte: start, lt: end },
            estado: GastoEstado.pendiente,
          },
        }),
        this.prisma.categoriaGasto.aggregate({
          where: { empresaId, deletedAt: null, activo: true },
          _sum: { presupuestoMensual: true },
        }),
        this.prisma.gasto.groupBy({
          by: ['categoriaGastoId'],
          where: monthWhere,
          _sum: { monto: true },
          orderBy: { _sum: { monto: 'desc' } },
          take: 1,
        }),
      ]);

    const totalMes = new Prisma.Decimal(totalMesAgg._sum.monto ?? 0);
    const presupuestoTotal = presupuestoAgg._sum.presupuestoMensual ?? null;
    const presupuestoUso =
      presupuestoTotal && presupuestoTotal.greaterThan(0)
        ? totalMes.dividedBy(presupuestoTotal).times(100).toNumber()
        : 0;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    let topCategoria: {
      id: string;
      nombre: string;
      color: string;
      monto: string;
    } | null = null;

    if (topGroup[0]) {
      const categoria = await this.prisma.categoriaGasto.findUnique({
        where: { id: topGroup[0].categoriaGastoId },
        select: { id: true, nombre: true, color: true },
      });

      if (categoria) {
        topCategoria = {
          id: categoria.id.toString(),
          nombre: categoria.nombre,
          color: categoria.color,
          monto: new Prisma.Decimal(topGroup[0]._sum?.monto ?? 0).toString(),
        };
      }
    }

    return {
      data: gastos.map((gasto) => this.toResponse(gasto)),
      meta: {
        page,
        limit,
        total,
        totalPages,
        month,
        year,
        totalMes: totalMes.toString(),
        pendientes,
        presupuestoTotal: presupuestoTotal ? presupuestoTotal.toString() : null,
        presupuestoUso: Number(presupuestoUso.toFixed(2)),
        topCategoria,
      },
    };
  }

  async create(empresaId: bigint, userId: bigint, dto: CreateExpenseDto) {
    await this.ensureCategoria(empresaId, dto.categoriaGastoId);

    if (dto.sucursalId) {
      await this.ensureSucursal(empresaId, dto.sucursalId);
    }

    const gasto = await this.prisma.gasto.create({
      data: {
        empresaId,
        sucursalId: dto.sucursalId ? BigInt(dto.sucursalId) : null,
        categoriaGastoId: BigInt(dto.categoriaGastoId),
        monto: this.toDecimal(dto.monto),
        fecha: this.parseFecha(dto.fecha),
        metodoPago: dto.metodoPago ?? 'efectivo',
        descripcion: this.cleanOptionalText(dto.descripcion),
        comprobanteRuc: dto.comprobanteRuc ?? false,
        recurrente: dto.recurrente ?? false,
        estado: GastoEstado.pendiente,
        registradoPorId: userId,
      },
      include: gastoInclude,
    });

    this.clearCache(empresaId);
    return this.toResponse(gasto);
  }

  async update(empresaId: bigint, id: bigint, dto: UpdateExpenseDto) {
    await this.ensureGastoExists(empresaId, id);

    const data: Prisma.GastoUncheckedUpdateInput = {};

    if (dto.categoriaGastoId !== undefined) {
      await this.ensureCategoria(empresaId, dto.categoriaGastoId);
      data.categoriaGastoId = BigInt(dto.categoriaGastoId);
    }

    if (dto.sucursalId !== undefined) {
      if (dto.sucursalId === null) {
        data.sucursalId = null;
      } else {
        await this.ensureSucursal(empresaId, dto.sucursalId);
        data.sucursalId = BigInt(dto.sucursalId);
      }
    }

    if (dto.monto !== undefined) {
      data.monto = this.toDecimal(dto.monto);
    }

    if (dto.fecha !== undefined) {
      data.fecha = this.parseFecha(dto.fecha);
    }

    if (dto.metodoPago !== undefined) {
      data.metodoPago = dto.metodoPago;
    }

    if (dto.descripcion !== undefined) {
      data.descripcion = this.cleanOptionalText(dto.descripcion);
    }

    if (dto.comprobanteRuc !== undefined) {
      data.comprobanteRuc = dto.comprobanteRuc;
    }

    if (dto.recurrente !== undefined) {
      data.recurrente = dto.recurrente;
    }

    const gasto = await this.prisma.gasto.update({
      where: { id },
      data,
      include: gastoInclude,
    });

    this.clearCache(empresaId);
    return this.toResponse(gasto);
  }

  async updateStatus(
    empresaId: bigint,
    id: bigint,
    userId: bigint,
    dto: UpdateExpenseStatusDto,
  ) {
    await this.ensureGastoExists(empresaId, id);

    const gasto = await this.prisma.gasto.update({
      where: { id },
      data: {
        estado: dto.estado,
        aprobadoPorId: dto.estado === 'pendiente' ? null : userId,
        aprobadoAt: dto.estado === 'pendiente' ? null : new Date(),
      },
      include: gastoInclude,
    });

    this.clearCache(empresaId);
    return this.toResponse(gasto);
  }

  async remove(empresaId: bigint, id: bigint) {
    await this.ensureGastoExists(empresaId, id);

    const gasto = await this.prisma.gasto.update({
      where: { id },
      data: { deletedAt: new Date() },
      include: gastoInclude,
    });

    this.clearCache(empresaId);
    return this.toResponse(gasto);
  }

  private async ensureGastoExists(empresaId: bigint, id: bigint) {
    const gasto = await this.prisma.gasto.findFirst({
      where: { id, empresaId, deletedAt: null },
      select: { id: true },
    });

    if (!gasto) {
      throw new NotFoundException('Gasto no encontrado');
    }
  }

  private async ensureCategoria(empresaId: bigint, id: number) {
    const categoria = await this.prisma.categoriaGasto.findFirst({
      where: { id: BigInt(id), empresaId, deletedAt: null },
      select: { id: true },
    });

    if (!categoria) {
      throw new NotFoundException('Categoria de gasto no encontrada');
    }
  }

  private async ensureSucursal(empresaId: bigint, id: number) {
    const sucursal = await this.prisma.sucursal.findFirst({
      where: { id: BigInt(id), empresaId },
      select: { id: true },
    });

    if (!sucursal) {
      throw new NotFoundException('Sucursal no encontrada');
    }
  }

  private parseFecha(value: string) {
    const normalized =
      value.length === 10 ? `${value}T00:00:00.000Z` : value;
    const date = new Date(normalized);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('La fecha no es valida');
    }

    return date;
  }

  private toDecimal(value: number) {
    return new Prisma.Decimal(value).toDecimalPlaces(2);
  }

  private cleanOptionalText(text?: string) {
    const cleanText = text?.trim().replace(/\s+/g, ' ');
    return cleanText || null;
  }

  private cachePrefix(empresaId: bigint) {
    return `gastos:list:${empresaId.toString()}`;
  }

  private clearCache(empresaId: bigint) {
    void empresaId;
    this.cache.deletePrefix('gastos:');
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

  private toResponse(gasto: GastoWithRelations) {
    return {
      id: gasto.id.toString(),
      empresaId: gasto.empresaId.toString(),
      sucursal: gasto.sucursal
        ? { id: gasto.sucursal.id.toString(), nombre: gasto.sucursal.nombre }
        : null,
      categoriaGasto: {
        id: gasto.categoriaGasto.id.toString(),
        nombre: gasto.categoriaGasto.nombre,
        color: gasto.categoriaGasto.color,
      },
      monto: gasto.monto.toString(),
      fecha: gasto.fecha.toISOString().slice(0, 10),
      metodoPago: gasto.metodoPago,
      descripcion: gasto.descripcion,
      comprobanteRuc: gasto.comprobanteRuc,
      recurrente: gasto.recurrente,
      estado: gasto.estado,
      registradoPor: {
        id: gasto.registradoPor.id.toString(),
        nombre: gasto.registradoPor.nombre,
        apellido: gasto.registradoPor.apellido,
      },
      aprobadoPor: gasto.aprobadoPor
        ? {
            id: gasto.aprobadoPor.id.toString(),
            nombre: gasto.aprobadoPor.nombre,
            apellido: gasto.aprobadoPor.apellido,
          }
        : null,
      aprobadoAt: gasto.aprobadoAt,
      createdAt: gasto.createdAt,
      updatedAt: gasto.updatedAt,
    };
  }
}
