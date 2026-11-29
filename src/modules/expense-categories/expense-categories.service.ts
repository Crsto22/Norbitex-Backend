import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GastoEstado, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ResponseCacheService } from '../../common/cache/response-cache.service';
import { CreateExpenseCategoryDto } from './dto/create-expense-category.dto';
import { FindExpenseCategoriesQueryDto } from './dto/find-expense-categories-query.dto';
import { UpdateExpenseCategoryDto } from './dto/update-expense-category.dto';

const DEFAULT_COLOR = '#101d69';

@Injectable()
export class ExpenseCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly cache: ResponseCacheService,
  ) {}

  async findAll(empresaId: bigint, query: FindExpenseCategoriesQueryDto) {
    return this.cache.getOrSet(
      this.cache.key(this.cachePrefix(empresaId), query),
      60_000,
      () => this.findAllUncached(empresaId, query),
    );
  }

  private async findAllUncached(
    empresaId: bigint,
    query: FindExpenseCategoriesQueryDto,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? this.getDefaultPaginationLimit();
    const search = query.search?.trim();
    const where: Prisma.CategoriaGastoWhereInput = {
      empresaId,
      deletedAt: null,
      ...(query.status ? { activo: query.status === 'active' } : {}),
      ...(search
        ? {
            OR: [
              { nombre: { contains: search, mode: 'insensitive' } },
              { nombreKey: { contains: this.buildNameKey(search) } },
              { descripcion: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [categories, total, activeTotal, inactiveTotal] =
      await this.prisma.$transaction([
        this.prisma.categoriaGasto.findMany({
          where,
          orderBy: [{ activo: 'desc' }, { nombre: 'asc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        this.prisma.categoriaGasto.count({ where }),
        this.prisma.categoriaGasto.count({
          where: {
            empresaId,
            deletedAt: null,
            activo: true,
          },
        }),
        this.prisma.categoriaGasto.count({
          where: {
            empresaId,
            deletedAt: null,
            activo: false,
          },
        }),
      ]);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
    const monthEnd = new Date(
      Date.UTC(now.getFullYear(), now.getMonth() + 1, 1),
    );
    const monthGroups = await this.prisma.gasto.groupBy({
      by: ['categoriaGastoId'],
      where: {
        empresaId,
        deletedAt: null,
        fecha: { gte: monthStart, lt: monthEnd },
        NOT: { estado: GastoEstado.rechazado },
      },
      _count: { _all: true },
      _sum: { monto: true },
    });
    const monthMap = new Map(
      monthGroups.map((group) => [
        group.categoriaGastoId.toString(),
        {
          gastosMes: group._count._all,
          gastadoMes: group._sum.monto ?? new Prisma.Decimal(0),
        },
      ]),
    );
    let totalGastadoMes = new Prisma.Decimal(0);
    let totalGastosMes = 0;

    for (const group of monthGroups) {
      totalGastadoMes = totalGastadoMes.plus(group._sum.monto ?? 0);
      totalGastosMes += group._count._all;
    }

    return {
      data: categories.map((category) =>
        this.toResponse(category, monthMap.get(category.id.toString())),
      ),
      meta: {
        page,
        limit,
        total,
        totalPages,
        activeTotal,
        inactiveTotal,
        totalGastadoMes: totalGastadoMes.toString(),
        totalGastosMes,
      },
    };
  }

  async create(empresaId: bigint, dto: CreateExpenseCategoryDto) {
    const nombre = this.cleanName(dto.nombre);
    const nombreKey = this.buildNameKey(nombre);
    const descripcion = this.cleanOptionalText(dto.descripcion);
    const color = this.cleanColor(dto.color);
    const presupuestoMensual = this.normalizePresupuesto(dto.presupuestoMensual);
    const existingCategory = await this.prisma.categoriaGasto.findUnique({
      where: {
        empresaId_nombreKey: {
          empresaId,
          nombreKey,
        },
      },
    });

    if (existingCategory && !existingCategory.deletedAt) {
      throw new ConflictException(
        'Ya existe una categoria de gasto con ese nombre',
      );
    }

    if (existingCategory?.deletedAt) {
      const restoredCategory = await this.prisma.categoriaGasto.update({
        where: { id: existingCategory.id },
        data: {
          nombre,
          descripcion,
          color,
          presupuestoMensual,
          activo: dto.activo ?? true,
          deletedAt: null,
        },
      });

      this.clearCache(empresaId);
      return this.toResponse(restoredCategory);
    }

    const category = await this.prisma.categoriaGasto.create({
      data: {
        empresaId,
        nombre,
        nombreKey,
        descripcion,
        color,
        presupuestoMensual,
        activo: dto.activo ?? true,
      },
    });

    this.clearCache(empresaId);
    return this.toResponse(category);
  }

  async update(empresaId: bigint, id: bigint, dto: UpdateExpenseCategoryDto) {
    await this.ensureCategoryExists(empresaId, id);

    const data: Prisma.CategoriaGastoUpdateInput = {};

    if (dto.nombre !== undefined) {
      const nombre = this.cleanName(dto.nombre);
      data.nombre = nombre;
      data.nombreKey = this.buildNameKey(nombre);
    }

    if (dto.descripcion !== undefined) {
      data.descripcion = this.cleanOptionalText(dto.descripcion);
    }

    if (dto.color !== undefined) {
      data.color = this.cleanColor(dto.color);
    }

    if (dto.presupuestoMensual !== undefined) {
      data.presupuestoMensual = this.normalizePresupuesto(
        dto.presupuestoMensual,
      );
    }

    if (dto.activo !== undefined) {
      data.activo = dto.activo;
    }

    try {
      const category = await this.prisma.categoriaGasto.update({
        where: { id },
        data,
      });

      this.clearCache(empresaId);
      return this.toResponse(category);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'Ya existe una categoria de gasto con ese nombre',
        );
      }

      throw error;
    }
  }

  async remove(empresaId: bigint, id: bigint) {
    await this.ensureCategoryExists(empresaId, id);

    const category = await this.prisma.categoriaGasto.update({
      where: { id },
      data: {
        activo: false,
        deletedAt: new Date(),
      },
    });

    this.clearCache(empresaId);
    return this.toResponse(category);
  }

  private async ensureCategoryExists(empresaId: bigint, id: bigint) {
    const category = await this.prisma.categoriaGasto.findFirst({
      where: {
        id,
        empresaId,
        deletedAt: null,
      },
      select: { id: true },
    });

    if (!category) {
      throw new NotFoundException('Categoria de gasto no encontrada');
    }
  }

  private cleanName(name: string) {
    return name.trim().replace(/\s+/g, ' ');
  }

  private buildNameKey(name: string) {
    return this.cleanName(name).toLowerCase();
  }

  private cleanOptionalText(text?: string) {
    const cleanText = text?.trim().replace(/\s+/g, ' ');
    return cleanText || null;
  }

  private cleanColor(color?: string) {
    return color?.trim() || DEFAULT_COLOR;
  }

  private normalizePresupuesto(value?: number | null) {
    if (value === undefined) {
      return undefined;
    }

    if (value === null) {
      return null;
    }

    return new Prisma.Decimal(value).toDecimalPlaces(2);
  }

  private cachePrefix(empresaId: bigint) {
    return `gastos:categories:${empresaId.toString()}`;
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

  private toResponse(
    category: {
      id: bigint;
      empresaId: bigint;
      nombre: string;
      descripcion: string | null;
      color: string;
      presupuestoMensual: Prisma.Decimal | null;
      activo: boolean;
      createdAt: Date;
      updatedAt: Date;
    },
    month?: { gastosMes: number; gastadoMes: Prisma.Decimal },
  ) {
    return {
      id: category.id.toString(),
      empresaId: category.empresaId.toString(),
      nombre: category.nombre,
      descripcion: category.descripcion,
      color: category.color,
      presupuestoMensual:
        category.presupuestoMensual === null
          ? null
          : category.presupuestoMensual.toString(),
      activo: category.activo,
      gastosMes: month?.gastosMes ?? 0,
      gastadoMes: month ? month.gastadoMes.toString() : '0.00',
      createdAt: category.createdAt,
      updatedAt: category.updatedAt,
    };
  }
}
