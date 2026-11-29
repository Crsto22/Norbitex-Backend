import { Injectable, NotFoundException } from '@nestjs/common';
import { GastoEstado, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { ResponseCacheService } from '../../common/cache/response-cache.service';
import { FindExpenseBudgetsQueryDto } from './dto/find-expense-budgets-query.dto';
import { UpdateExpenseBudgetDto } from './dto/update-expense-budget.dto';
import { UpsertExpenseBudgetDto } from './dto/upsert-expense-budget.dto';

@Injectable()
export class ExpenseBudgetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: ResponseCacheService,
  ) {}

  async findAll(empresaId: bigint, query: FindExpenseBudgetsQueryDto) {
    return this.cache.getOrSet(
      this.cache.key(this.cachePrefix(empresaId), query),
      30_000,
      () => this.findAllUncached(empresaId, query),
    );
  }

  private async findAllUncached(
    empresaId: bigint,
    query: FindExpenseBudgetsQueryDto,
  ) {
    const now = new Date();
    const month = query.month ?? now.getMonth() + 1;
    const year = query.year ?? now.getFullYear();
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));

    const budgets = await this.prisma.presupuestoGasto.findMany({
      where: { empresaId, month, year },
      include: {
        categoriaGasto: { select: { id: true, nombre: true, color: true } },
      },
      orderBy: { categoriaGasto: { nombre: 'asc' } },
    });

    const categoryIds = budgets.map((budget) => budget.categoriaGastoId);
    const spentGroups = categoryIds.length
      ? await this.prisma.gasto.groupBy({
          by: ['categoriaGastoId'],
          where: {
            empresaId,
            deletedAt: null,
            fecha: { gte: start, lt: end },
            NOT: { estado: GastoEstado.rechazado },
            categoriaGastoId: { in: categoryIds },
          },
          _sum: { monto: true },
        })
      : [];
    const spentByCategory = new Map(
      spentGroups.map((group) => [
        group.categoriaGastoId.toString(),
        group._sum.monto ?? new Prisma.Decimal(0),
      ]),
    );

    let totalPresupuestado = new Prisma.Decimal(0);
    let totalGastado = new Prisma.Decimal(0);

    const data = budgets.map((budget) => {
      const gastado =
        spentByCategory.get(budget.categoriaGastoId.toString()) ??
        new Prisma.Decimal(0);
      totalPresupuestado = totalPresupuestado.plus(budget.monto);
      totalGastado = totalGastado.plus(gastado);

      return this.toResponse(budget, gastado);
    });

    const usoGeneral = totalPresupuestado.greaterThan(0)
      ? totalGastado.dividedBy(totalPresupuestado).times(100).toNumber()
      : 0;

    return {
      data,
      summary: {
        month,
        year,
        totalPresupuestado: totalPresupuestado.toString(),
        totalGastado: totalGastado.toString(),
        usoGeneral: Number(usoGeneral.toFixed(2)),
      },
    };
  }

  async upsert(empresaId: bigint, dto: UpsertExpenseBudgetDto) {
    await this.ensureCategoria(empresaId, dto.categoriaGastoId);

    const budget = await this.prisma.presupuestoGasto.upsert({
      where: {
        empresaId_categoriaGastoId_month_year: {
          empresaId,
          categoriaGastoId: BigInt(dto.categoriaGastoId),
          month: dto.month,
          year: dto.year,
        },
      },
      update: { monto: this.toDecimal(dto.monto) },
      create: {
        empresaId,
        categoriaGastoId: BigInt(dto.categoriaGastoId),
        month: dto.month,
        year: dto.year,
        monto: this.toDecimal(dto.monto),
      },
      include: {
        categoriaGasto: { select: { id: true, nombre: true, color: true } },
      },
    });

    const gastado = await this.getSpent(
      empresaId,
      budget.categoriaGastoId,
      budget.month,
      budget.year,
    );

    this.clearCache(empresaId);
    return this.toResponse(budget, gastado);
  }

  async update(empresaId: bigint, id: bigint, dto: UpdateExpenseBudgetDto) {
    await this.ensureBudgetExists(empresaId, id);

    const budget = await this.prisma.presupuestoGasto.update({
      where: { id },
      data: { monto: this.toDecimal(dto.monto) },
      include: {
        categoriaGasto: { select: { id: true, nombre: true, color: true } },
      },
    });

    const gastado = await this.getSpent(
      empresaId,
      budget.categoriaGastoId,
      budget.month,
      budget.year,
    );

    this.clearCache(empresaId);
    return this.toResponse(budget, gastado);
  }

  async remove(empresaId: bigint, id: bigint) {
    await this.ensureBudgetExists(empresaId, id);

    await this.prisma.presupuestoGasto.delete({ where: { id } });
    this.clearCache(empresaId);

    return { deleted: true, id: id.toString() };
  }

  private async ensureBudgetExists(empresaId: bigint, id: bigint) {
    const budget = await this.prisma.presupuestoGasto.findFirst({
      where: { id, empresaId },
      select: { id: true },
    });

    if (!budget) {
      throw new NotFoundException('Presupuesto no encontrado');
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

  private async getSpent(
    empresaId: bigint,
    categoriaGastoId: bigint,
    month: number,
    year: number,
  ) {
    const start = new Date(Date.UTC(year, month - 1, 1));
    const end = new Date(Date.UTC(year, month, 1));
    const aggregate = await this.prisma.gasto.aggregate({
      where: {
        empresaId,
        deletedAt: null,
        categoriaGastoId,
        fecha: { gte: start, lt: end },
        NOT: { estado: GastoEstado.rechazado },
      },
      _sum: { monto: true },
    });

    return new Prisma.Decimal(aggregate._sum.monto ?? 0);
  }

  private toDecimal(value: number) {
    return new Prisma.Decimal(value).toDecimalPlaces(2);
  }

  private cachePrefix(empresaId: bigint) {
    return `gastos:budgets:${empresaId.toString()}`;
  }

  private clearCache(empresaId: bigint) {
    void empresaId;
    this.cache.deletePrefix('gastos:');
  }

  private toResponse(
    budget: {
      id: bigint;
      categoriaGastoId: bigint;
      month: number;
      year: number;
      monto: Prisma.Decimal;
      createdAt: Date;
      updatedAt: Date;
      categoriaGasto: { id: bigint; nombre: string; color: string };
    },
    gastado: Prisma.Decimal,
  ) {
    const uso = budget.monto.greaterThan(0)
      ? gastado.dividedBy(budget.monto).times(100).toNumber()
      : 0;

    return {
      id: budget.id.toString(),
      categoriaGasto: {
        id: budget.categoriaGasto.id.toString(),
        nombre: budget.categoriaGasto.nombre,
        color: budget.categoriaGasto.color,
      },
      month: budget.month,
      year: budget.year,
      monto: budget.monto.toString(),
      gastado: gastado.toString(),
      uso: Number(uso.toFixed(2)),
      createdAt: budget.createdAt,
      updatedAt: budget.updatedAt,
    };
  }
}
