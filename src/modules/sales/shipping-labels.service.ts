import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import PDFDocument from 'pdfkit';
import sharp from 'sharp';
import { Prisma, VentaEnvioEstado } from '@prisma/client';
import {
  scopedCreatorId,
  type CommercialScope,
} from '../../common/commercial-access';
import { PrismaService } from '../../prisma/prisma.service';
import { LocalPdfLogoStorageService } from '../storage/local-pdf-logo-storage.service';
import {
  BatchShippingLabelItemDto,
  PrintShippingLabelBatchDto,
  PrintShippingLabelDto,
  type ShippingLabelColumns,
} from './dto/shipping-label.dto';

const LABEL_WIDTH = 115 * 2.834645669;
const LABEL_HEIGHT = 60 * 2.834645669;
const A4_WIDTH = 210 * 2.834645669;
const A4_HEIGHT = 297 * 2.834645669;
const MAX_LABELS_PER_BATCH = 250;

const COLORS = {
  text: '#111827',
  muted: '#6b7280',
  subtle: '#374151',
  border: '#d1d5db',
  divider: '#e5e7eb',
  soft: '#f3f4f6',
};

const COURIER_LOGO_FILES: Record<string, string> = {
  SHALOM: 'shalom.jpg',
  OLVA: 'olva1.jpg',
  MARVISUR: 'marvisur.png',
};

type RenderOptions = {
  columns: ShippingLabelColumns;
};

type LabelFrame = { x: number; y: number; width: number; height: number };

type ShippingLabelSnapshot = {
  shippingId: bigint;
  salePublicId: string;
  saleCode: string;
  businessName: string;
  businessLogo: Buffer | null;
  branchName: string | null;
  service: string;
  serviceLabel: string;
  footerLabel: string;
  destinationTitle: string;
  shippingCode: string;
  recipientName: string;
  recipientDocumentType: string;
  recipientDocument: string | null;
  recipientPhone: string | null;
  agencyName: string;
  agencyAddress: string | null;
  agencyLocation: string | null;
  products: Array<{ description: string; quantity: number }>;
  courierLogoPath: string | null;
  dateLabel: string;
};

const PICKUP_METHOD = 'RECOJO';
const LOCAL_DELIVERY_METHODS = ['MOTORIZADO', 'DOMICILIO'] as const;

const shippingLabelSaleSelect = {
  publicId: true,
  correlativo: true,
  empresa: {
    select: {
      id: true,
      nombreComercial: true,
      razonSocial: true,
      logoUrl: true,
      logoPdfUrl: true,
    },
  },
  sucursal: { select: { nombre: true } },
  cliente: {
    select: {
      nombre: true,
      numeroDocumento: true,
      telefono: true,
      tipoDocumento: true,
    },
  },
  detalles: {
    select: { descripcion: true, cantidad: true },
    orderBy: { id: 'asc' as const },
  },
  envio: true,
} satisfies Prisma.VentaSelect;

type ShippingLabelSale = Prisma.VentaGetPayload<{
  select: typeof shippingLabelSaleSelect;
}>;

@Injectable()
export class ShippingLabelsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly localPdfLogoStorageService: LocalPdfLogoStorageService,
  ) {}

  async individual(
    empresaId: bigint,
    scope: CommercialScope,
    userId: bigint,
    publicId: string,
    dto: PrintShippingLabelDto,
  ) {
    const snapshot = await this.snapshot(empresaId, scope, publicId);
    const options = this.options(dto);
    const labels = [{ snapshot, packageCount: dto.packageCount }];
    const buffer = await this.render(labels, options);
    await this.audit(userId, labels, options);
    return {
      buffer,
      filename: `etiquetas-${safeFileName(snapshot.saleCode)}.pdf`,
    };
  }

  async batch(
    empresaId: bigint,
    scope: CommercialScope,
    userId: bigint,
    dto: PrintShippingLabelBatchDto,
  ) {
    const items = this.uniqueItems(dto.sales);
    const totalLabels = items.reduce((sum, item) => sum + item.packageCount, 0);
    if (totalLabels > MAX_LABELS_PER_BATCH) {
      throw new BadRequestException(
        `La impresion por lote admite hasta ${MAX_LABELS_PER_BATCH} etiquetas`,
      );
    }
    const snapshots = await this.snapshots(empresaId, scope, items);
    const options = this.options(dto);
    const buffer = await this.render(snapshots, options);
    await this.audit(userId, snapshots, options);
    return { buffer, filename: 'etiquetas-envios.pdf' };
  }

  private uniqueItems(items: BatchShippingLabelItemDto[]) {
    const unique = new Map<string, BatchShippingLabelItemDto>();
    for (const item of items) unique.set(item.publicId, item);
    return Array.from(unique.values());
  }

  private async snapshots(
    empresaId: bigint,
    scope: CommercialScope,
    items: BatchShippingLabelItemDto[],
  ) {
    const sales = await this.prisma.venta.findMany({
      where: {
        publicId: { in: items.map((item) => item.publicId) },
        empresaId,
        ...(scope.branchId ? { sucursalId: scope.branchId } : {}),
        ...(scopedCreatorId(scope)
          ? { creadoPorId: scopedCreatorId(scope)! }
          : {}),
        envio: { isNot: null },
      },
      select: shippingLabelSaleSelect,
    });
    const byPublicId = new Map(sales.map((sale) => [sale.publicId, sale]));
    const logoCache = new Map<string, Promise<Buffer | null>>();

    return Promise.all(
      items.map(async (item) => {
        const sale = byPublicId.get(item.publicId);
        if (!sale?.envio) throw new NotFoundException('Envio no encontrado');
        return {
          snapshot: await this.buildSnapshot(sale, logoCache),
          packageCount: item.packageCount,
        };
      }),
    );
  }

  private async snapshot(
    empresaId: bigint,
    scope: CommercialScope,
    publicId: string,
  ): Promise<ShippingLabelSnapshot> {
    const sale = await this.prisma.venta.findFirst({
      where: {
        publicId,
        empresaId,
        ...(scope.branchId ? { sucursalId: scope.branchId } : {}),
        ...(scopedCreatorId(scope)
          ? { creadoPorId: scopedCreatorId(scope)! }
          : {}),
        envio: { isNot: null },
      },
      select: shippingLabelSaleSelect,
    });
    if (!sale?.envio) throw new NotFoundException('Envio no encontrado');
    return this.buildSnapshot(sale, new Map());
  }

  private async buildSnapshot(
    sale: ShippingLabelSale,
    logoCache: Map<string, Promise<Buffer | null>>,
  ): Promise<ShippingLabelSnapshot> {
    const envio = sale.envio!;
    const metodoEnvio = (envio.metodoEnvio ?? '').trim().toUpperCase();
    const isPickup = metodoEnvio === PICKUP_METHOD;
    const isLocalDelivery = (
      LOCAL_DELIVERY_METHODS as readonly string[]
    ).includes(metodoEnvio);
    if (envio.estado !== VentaEnvioEstado.recibido) {
      throw new BadRequestException(
        'El envio debe estar recibido antes de imprimir la etiqueta',
      );
    }
    if (!isLocalDelivery && !isPickup && !envio.agencia) {
      throw new BadRequestException(
        'Seleccione el courier del envio antes de imprimir la etiqueta',
      );
    }

    const courier =
      !isPickup && !isLocalDelivery ? (envio.agencia as string) : null;
    const recipientName =
      envio.nombreCompleto?.trim() || sale.cliente?.nombre?.trim() || 'CLIENTE';
    const recipientDocument =
      envio.dni || sale.cliente?.numeroDocumento || null;
    const recipientDocumentType = envio.dni
      ? envio.tipoDocumento?.trim() || 'DNI'
      : sale.cliente?.tipoDocumento
        ? String(sale.cliente.tipoDocumento).toUpperCase()
        : 'DNI';
    const agencyLocation = isPickup
      ? null
      : [
          envio.agenciaDepartamento,
          envio.agenciaProvincia,
          envio.agenciaDistrito,
        ]
          .filter(Boolean)
          .join(' / ') || null;
    const referencia = envio.referenciaEntrega?.trim();
    const pickupAddress =
      envio.agenciaDireccion?.trim() || envio.direccionEntrega?.trim() || null;
    const pickupStoreName =
      sale.sucursal?.nombre?.trim() || envio.agenciaNombre?.trim() || 'TIENDA';
    const agencyName = isPickup
      ? pickupStoreName
      : isLocalDelivery
        ? envio.direccionEntrega?.trim() || 'SIN DIRECCION'
        : shortAgencyName(envio.agenciaNombre) || (envio.agencia as string);
    const agencyAddress = isPickup
      ? pickupAddress
      : isLocalDelivery
        ? referencia
          ? `Ref: ${referencia}`
          : null
        : envio.agenciaDireccion;
    const businessLogo = await this.resolveBusinessLogo(
      sale.empresa,
      logoCache,
    );
    const dateSource = envio.fechaEnvio ?? envio.createdAt;
    const dateTimeZone = envio.fechaEnvio ? 'UTC' : 'America/Lima';

    return {
      shippingId: envio.id,
      salePublicId: sale.publicId,
      saleCode: sale.correlativo,
      businessName:
        sale.empresa.nombreComercial || sale.empresa.razonSocial || 'NUVEX',
      businessLogo,
      branchName: sale.sucursal?.nombre ?? null,
      service: isPickup
        ? PICKUP_METHOD
        : isLocalDelivery
          ? metodoEnvio
          : (envio.agencia as string),
      serviceLabel: isPickup
        ? 'RECOJO EN TIENDA'
        : isLocalDelivery
          ? metodoEnvio
          : (envio.agencia as string),
      footerLabel: isPickup
        ? 'RECOJO'
        : isLocalDelivery
          ? metodoEnvio
          : (envio.agencia as string),
      destinationTitle: isPickup
        ? 'RECOJO EN TIENDA'
        : isLocalDelivery
          ? 'DIRECCION DE ENTREGA'
          : 'DESTINO',
      shippingCode: envio.codigoPublico,
      recipientName,
      recipientDocumentType,
      recipientDocument,
      recipientPhone: envio.celular || sale.cliente?.telefono || null,
      agencyName,
      agencyAddress,
      agencyLocation,
      products: sale.detalles.map((detail) => ({
        description: detail.descripcion || 'Producto',
        quantity: detail.cantidad,
      })),
      courierLogoPath: this.courierLogoPath(courier),
      dateLabel: formatLabelDate(dateSource, dateTimeZone),
    };
  }

  private resolveBusinessLogo(
    empresa: { logoUrl: string | null; logoPdfUrl: string | null },
    cache: Map<string, Promise<Buffer | null>>,
  ) {
    const key = empresa.logoPdfUrl ?? empresa.logoUrl;
    if (!key) return Promise.resolve(null);
    const cached = cache.get(key);
    if (cached) return cached;
    const pending = this.loadBusinessLogo(empresa);
    cache.set(key, pending);
    return pending;
  }

  private async loadBusinessLogo(empresa: {
    logoUrl: string | null;
    logoPdfUrl: string | null;
  }) {
    let buffer: Buffer | null = null;
    const localDataUri = await this.localPdfLogoStorageService.resolveToDataUri(
      empresa.logoPdfUrl,
    );
    if (localDataUri) {
      buffer = Buffer.from(
        localDataUri.slice(localDataUri.indexOf(',') + 1),
        'base64',
      );
    } else if (empresa.logoUrl) {
      buffer = await this.fetchRemoteImage(empresa.logoUrl);
    }
    if (!buffer) return null;
    try {
      return await sharp(buffer).png().toBuffer();
    } catch {
      return null;
    }
  }

  private async fetchRemoteImage(url: string) {
    try {
      const response = await fetch(url);
      if (!response.ok) return null;
      return Buffer.from(await response.arrayBuffer());
    } catch {
      return null;
    }
  }

  private courierLogoPath(courier: string | null) {
    if (!courier) return null;
    const fileName = COURIER_LOGO_FILES[courier];
    if (!fileName) return null;
    const path = resolve(process.cwd(), 'public', 'agencia', fileName);
    return existsSync(path) ? path : null;
  }

  private audit(
    userId: bigint,
    labels: Array<{
      snapshot: ShippingLabelSnapshot;
      packageCount: number;
    }>,
    options: RenderOptions,
  ) {
    return this.prisma.ventaEnvioEtiquetaImpresion.createMany({
      data: labels.map(({ snapshot, packageCount }) => ({
        ventaEnvioId: snapshot.shippingId,
        cantidadBultos: packageCount,
        snapshot: {
          ...toAuditSnapshot(snapshot),
          shippingId: snapshot.shippingId.toString(),
          print: options,
        },
        impresoPorId: userId,
      })),
    });
  }

  private options(
    dto: Pick<PrintShippingLabelDto | PrintShippingLabelBatchDto, 'columns'>,
  ): RenderOptions {
    return {
      columns: dto.columns,
    };
  }

  private render(
    labels: Array<{
      snapshot: ShippingLabelSnapshot;
      packageCount: number;
    }>,
    options: RenderOptions,
  ) {
    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        autoFirstPage: false,
        size: [A4_WIDTH, A4_HEIGHT],
        margin: 0,
        compress: true,
      });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pages: Array<{ snapshot: ShippingLabelSnapshot }> = [];
      for (const { snapshot, packageCount } of labels) {
        for (let index = 0; index < packageCount; index += 1) {
          pages.push({ snapshot });
        }
      }

      const frames = this.a4Frames(options);
      for (let offset = 0; offset < pages.length; offset += frames.length) {
        doc.addPage({ size: [A4_WIDTH, A4_HEIGHT], margin: 0 });
        const pageItems = pages.slice(offset, offset + frames.length);
        for (let index = 0; index < pageItems.length; index += 1) {
          const page = pageItems[index];
          this.drawLabelInFrame(doc, page.snapshot, frames[index]);
        }
      }
      doc.end();
    });
  }

  private a4Frames(options: RenderOptions): LabelFrame[] {
    const margin = 18;
    const gap = 10;
    const columns = options.columns;
    const rows = columns === 1 ? 3 : 5;
    const width = (A4_WIDTH - margin * 2 - gap * (columns - 1)) / columns;
    const height = (A4_HEIGHT - margin * 2 - gap * (rows - 1)) / rows;

    return Array.from({ length: columns * rows }, (_, index) => {
      const column = index % columns;
      const row = Math.floor(index / columns);
      return {
        x: margin + column * (width + gap),
        y: margin + row * (height + gap),
        width,
        height,
      };
    });
  }

  private drawLabelInFrame(
    doc: PDFKit.PDFDocument,
    label: ShippingLabelSnapshot,
    frame: LabelFrame,
  ) {
    const scale = Math.min(
      frame.width / LABEL_WIDTH,
      frame.height / LABEL_HEIGHT,
    );
    const width = LABEL_WIDTH * scale;
    const height = LABEL_HEIGHT * scale;
    doc.save();
    doc.translate(
      frame.x + (frame.width - width) / 2,
      frame.y + (frame.height - height) / 2,
    );
    doc.scale(scale);
    this.drawLabel(doc, label);
    doc.restore();
  }

  private drawLabel(doc: PDFKit.PDFDocument, label: ShippingLabelSnapshot) {
    const margin = 8;
    const width = LABEL_WIDTH - margin * 2;

    // Header: logo o inicial + nombre del negocio.
    let y = 6;
    if (label.businessLogo) {
      doc.image(label.businessLogo, margin, y, {
        fit: [26, 20],
        valign: 'center',
      });
      doc
        .font('Helvetica-Bold')
        .fontSize(14)
        .fillColor(COLORS.text)
        .text(label.businessName, margin + 32, y + 2, {
          width: width - 32,
          height: 18,
          ellipsis: true,
        });
    } else {
      const initial = label.businessName.trim().charAt(0).toUpperCase() || 'N';
      doc
        .circle(margin + 10, y + 10, 10)
        .fillAndStroke(COLORS.soft, COLORS.border);
      doc
        .font('Helvetica-Bold')
        .fontSize(13)
        .fillColor(COLORS.text)
        .text(initial, margin, y + 2, { width: 20, align: 'center' });
      doc
        .font('Helvetica-Bold')
        .fontSize(14)
        .fillColor(COLORS.text)
        .text(label.businessName, margin + 26, y + 2, {
          width: width - 26,
          height: 18,
          ellipsis: true,
        });
    }
    this.line(doc, margin, 28, width, 0.7, COLORS.divider);

    // Destinatario.
    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text('DESTINATARIO', margin, 31);
    doc
      .font('Helvetica-Bold')
      .fontSize(16)
      .fillColor(COLORS.text)
      .text(label.recipientName.toUpperCase(), margin, 36, {
        width,
        height: 17,
        ellipsis: true,
      });

    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text(label.recipientDocumentType, margin, 54);
    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text('CELULAR', margin + width * 0.52, 54);
    if (label.recipientDocument) {
      doc
        .font('Helvetica-Bold')
        .fontSize(13)
        .fillColor(COLORS.text)
        .text(label.recipientDocument, margin, 60, {
          width: width * 0.5,
          height: 14,
          ellipsis: true,
        });
    }
    if (label.recipientPhone) {
      doc
        .font('Helvetica-Bold')
        .fontSize(13)
        .fillColor(COLORS.text)
        .text(label.recipientPhone, margin + width * 0.52, 60, {
          width: width * 0.48,
          height: 14,
          ellipsis: true,
        });
    }
    this.line(doc, margin, 77, width, 0.7, COLORS.divider);

    // Destino.
    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text(label.destinationTitle, margin, 81);

    y = 87;
    if (label.agencyLocation) {
      doc
        .font('Helvetica')
        .fontSize(10.5)
        .fillColor(COLORS.subtle)
        .text(label.agencyLocation, margin, y, {
          width,
          height: 11,
          ellipsis: true,
        });
      y += 12;
    }
    doc
      .font('Helvetica-Bold')
      .fontSize(13.5)
      .fillColor(COLORS.text)
      .text(label.agencyName, margin, y, {
        width,
        height: 16,
        ellipsis: true,
      });
    y += 17;
    if (label.agencyAddress) {
      doc
        .font('Helvetica')
        .fontSize(10.5)
        .fillColor(COLORS.subtle)
        .text(label.agencyAddress, margin, y, {
          width,
          height: 22,
          ellipsis: true,
        });
    }

    // Pie: logo del courier (o metodo) + fecha.
    this.line(doc, margin, 143, width, 0.7, COLORS.divider);
    if (label.courierLogoPath) {
      doc.image(label.courierLogoPath, margin, 148, { fit: [62, 16] });
    } else {
      doc
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor(COLORS.text)
        .text(label.footerLabel, margin, 149, {
          width: width * 0.6,
          height: 12,
          ellipsis: true,
        });
    }
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor(COLORS.text)
      .text(label.dateLabel, margin, 149, { width, align: 'right' });

    // Borde exterior redondeado, sin fondo de color.
    doc
      .roundedRect(2, 2, LABEL_WIDTH - 4, LABEL_HEIGHT - 4, 4)
      .lineWidth(0.8)
      .strokeColor(COLORS.border)
      .stroke();
  }

  private line(
    doc: PDFKit.PDFDocument,
    x: number,
    y: number,
    width: number,
    lineWidth: number,
    color: string,
  ) {
    doc
      .moveTo(x, y)
      .lineTo(x + width, y)
      .lineWidth(lineWidth)
      .strokeColor(color)
      .stroke();
  }
}

function safeFileName(value: string) {
  return value.replace(/[^a-zA-Z0-9-_]/g, '-');
}

function shortAgencyName(value: string | null | undefined) {
  const text = (value ?? '').trim();
  if (!text) return '';
  const parts = text
    .split(' / ')
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : text;
}

function formatLabelDate(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('es-PE', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    timeZone,
  }).formatToParts(date);
  const weekday = parts.find((part) => part.type === 'weekday')?.value ?? '';
  const day = parts.find((part) => part.type === 'day')?.value ?? '';
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  const text = `${weekday} ${day}/${month}`.replace(/\s+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function toAuditSnapshot(snapshot: ShippingLabelSnapshot) {
  const { businessLogo, courierLogoPath, ...rest } = snapshot;
  return {
    ...rest,
    hasBusinessLogo: Boolean(businessLogo),
    courierLogo: courierLogoPath ? basename(courierLogoPath) : null,
  };
}
