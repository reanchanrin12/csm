import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { CostCategory } from '@csm/contracts';

export interface CreateBillDto {
  billNumber: string;
  supplierId: string;
  category: CostCategory;
  totalAmount: number;
  paidAmount?: number;
  billDate: string;
  description?: string;
  allocations: {
    vehicleId?: string;
    vin: string;
    amount: number;
    costType?: CostCategory;
    note?: string;
  }[];
}

export interface UpdateBillDto {
  supplierId?: string;
  paidAmount?: number;
  billDate?: string;
  description?: string;
  totalAmount?: number;
  allocations?: Array<{
    vehicleId?: string;
    vin: string;
    costType?: CostCategory;
    amount: number;
    note?: string;
  }>;
}

@Injectable()
export class CostsService {
  private readonly logger = new Logger(CostsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // 0. Fetch options for Landed Cost Bills & Allocations
  async getOptions() {
    const [suppliers, vehicles] = await Promise.all([
      this.prisma.supplier.findMany({
        select: {
          id: true,
          nameEn: true,
          nameKh: true,
          country: true,
          phone: true,
          phone2: true,
          email: true,
          website: true,
          address: true,
          note: true,
          category: true,
        },
        orderBy: { nameEn: 'asc' },
      }),
      this.prisma.vehicle.findMany({
        where: { status: { not: 'SOLD' } },
        select: {
          id: true,
          vin: true,
          madeYear: true,
          exteriorColor: true,
          status: true,
          model: {
            select: {
              name: true,
              brand: { select: { name: true } },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      suppliers,
      vehicles: vehicles.map((v) => ({
        id: v.id,
        vin: v.vin,
        brand: v.model.brand.name,
        model: v.model.name,
        madeYear: v.madeYear,
        color: v.exteriorColor,
        status: v.status,
        displayName: `${v.madeYear} ${v.model.brand.name} ${v.model.name} (${v.vin}) - [${v.status}]`,
      })),
    };
  }

  // 1. Create a landed cost bill and allocate cost items to vehicles
  async createBill(dto: CreateBillDto) {
    try {
      if (!dto.billNumber || !dto.billNumber.trim()) {
        throw new BadRequestException('Invoice/Bill number is required.');
      }
      if (!dto.supplierId || !dto.supplierId.trim()) {
        throw new BadRequestException('Supplier/Transport company is required.');
      }
      if (!dto.allocations || dto.allocations.length === 0) {
        throw new BadRequestException('At least one vehicle fee allocation is required.');
      }

      // Verify supplier exists
      const supplier = await this.prisma.supplier.findUnique({
        where: { id: dto.supplierId.trim() },
      });
      if (!supplier) {
        throw new BadRequestException(`Supplier with ID ${dto.supplierId} not found.`);
      }

      const existing = await this.prisma.landedCostBill.findUnique({
        where: { billNumber: dto.billNumber.trim() },
      });
      if (existing) {
        throw new ConflictException(`Bill ${dto.billNumber.trim()} already exists.`);
      }

      // Defensive handling for category & totalAmount
      const validCategories = new Set(['TAX', 'CLEARANCE', 'TRANSPORT', 'CONTAINER', 'LABOR', 'REPAIR', 'ACCESSORY']);
      let category: CostCategory = dto.category;
      if (!validCategories.has(category as string)) {
        category = 'TRANSPORT';
      }

      let totalAmount = Number(dto.totalAmount);
      if (isNaN(totalAmount) || totalAmount === undefined) {
        totalAmount = (dto.allocations || []).reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
      }

      const paidAmount = Number(dto.paidAmount) || 0;

      let billDate = new Date(dto.billDate);
      if (isNaN(billDate.getTime())) {
        billDate = new Date();
      }

      // Verify all VINs / vehicleIds exist
      const vehicleIds = (dto.allocations || [])
        .map((a: any) => (a.vehicleId || a.carId)?.trim?.())
        .filter(Boolean);
      const vins = (dto.allocations || [])
        .map((a) => a.vin?.trim?.())
        .filter(Boolean);

      const vehicles = await this.prisma.vehicle.findMany({
        where: {
          OR: [
            ...(vehicleIds.length > 0 ? [{ id: { in: vehicleIds } }] : []),
            ...(vins.length > 0
              ? [
                  { vin: { in: vins } },
                  { vin: { in: vins.map((v) => v.toUpperCase()) } },
                  { vin: { in: vins.map((v) => v.toLowerCase()) } },
                  ...vins.map((v) => ({ vin: { contains: v, mode: 'insensitive' as const } })),
                ]
              : []),
          ],
        },
        select: { id: true, vin: true },
      });

      const vinToIdMap = new Map<string, string>();
      vehicles.forEach((v) => {
        vinToIdMap.set(v.id, v.id);
        vinToIdMap.set(v.vin.trim().toLowerCase(), v.id);
        vinToIdMap.set(v.vin.toLowerCase(), v.id);
        vinToIdMap.set(v.vin, v.id);
      });

      for (const alloc of dto.allocations || []) {
        const vId = (alloc as any).vehicleId ? vinToIdMap.get((alloc as any).vehicleId) : null;
        const byVin = alloc.vin ? vinToIdMap.get(alloc.vin.trim().toLowerCase()) : null;
        if (!vId && !byVin) {
          throw new NotFoundException(
            `Vehicle with VIN "${alloc.vin}" not found in inventory. It may have been removed or deleted. Please refresh the page.`,
          );
        }
      }

      // Create bill and cost items in transaction
      return await this.prisma.$transaction(async (tx) => {
        const bill = await tx.landedCostBill.create({
          data: {
            billNumber: dto.billNumber.trim(),
            supplierId: dto.supplierId.trim(),
            category,
            totalAmount,
            paidAmount,
            billDate,
            description: dto.description || (dto as any).notes,
          },
        });

        // Create individual cost items linked to each vehicle
        for (const alloc of dto.allocations || []) {
          const vehicleId =
            ((alloc as any).vehicleId ? vinToIdMap.get((alloc as any).vehicleId) : null) ||
            vinToIdMap.get(alloc.vin.trim().toLowerCase())!;
          let costType = alloc.costType;
          if (!validCategories.has(costType as string)) {
            costType = category;
          }

          await tx.vehicleCostItem.create({
            data: {
              vehicleId,
              costType: costType as CostCategory,
              amount: Number(alloc.amount) || 0,
              billId: bill.id,
              note: alloc.note,
            },
          });
        }

        return tx.landedCostBill.findUnique({
          where: { id: bill.id },
          include: {
            supplier: true,
            costItems: { include: { vehicle: true } },
          },
        });
      });
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      this.logger.error(`Error in createBill: ${err?.message}`, err?.stack);
      throw new BadRequestException(err?.message || 'Failed to create landed cost bill.');
    }
  }

  // 2. Get bills list filtered by category, VIN or billNumber
  async getBills(
    category?: CostCategory,
    searchVin?: string,
    billNumber?: string,
    type?: 'shipping' | 'tax_clearance',
  ) {
    const where: any = {};
    if (type === 'shipping') {
      where.category = { in: ['TRANSPORT', 'CONTAINER', 'LABOR'] };
    } else if (type === 'tax_clearance') {
      where.category = { in: ['CLEARANCE', 'TAX'] };
    } else if (category) {
      where.category = category;
    }
    if (billNumber && billNumber.trim()) {
      where.billNumber = { contains: billNumber.trim(), mode: 'insensitive' };
    }
    if (searchVin && searchVin.trim()) {
      where.costItems = {
        some: {
          vehicle: {
            vin: { contains: searchVin.trim(), mode: 'insensitive' },
          },
        },
      };
    }

    const bills = await this.prisma.landedCostBill.findMany({
      where,
      include: {
        supplier: true,
        costItems: {
          include: {
            vehicle: {
              select: {
                id: true,
                vin: true,
                madeYear: true,
                exteriorColor: true,
                model: { select: { name: true, brand: { select: { name: true } } } },
              },
            },
          },
        },
      },
      orderBy: { billDate: 'desc' },
    });

    return bills.map((b) => ({
      id: b.id,
      billNumber: b.billNumber,
      category: b.category,
      supplierId: b.supplierId,
      supplierName: b.supplier.nameKh || b.supplier.nameEn,
      totalAmount: Number(b.totalAmount),
      paidAmount: Number(b.paidAmount),
      balance: Number(b.totalAmount) - Number(b.paidAmount),
      billDate: b.billDate.toISOString(),
      description: b.description,
      vehicles: b.costItems.map((ci) => ({
        id: ci.id,
        vin: ci.vehicle.vin,
        brand: ci.vehicle.model.brand.name,
        model: ci.vehicle.model.name,
        madeYear: ci.vehicle.madeYear,
        color: ci.vehicle.exteriorColor,
        costType: ci.costType,
        vehicleName: `${ci.vehicle.model.brand.name} ${ci.vehicle.model.name}`,
        allocatedAmount: Number(ci.amount),
      })),
    }));
  }

  // 2.1 Update bill
  async updateBill(id: string, dto: UpdateBillDto) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const bill = await tx.landedCostBill.findUnique({
          where: { id },
          include: { costItems: true },
        });
        if (!bill) throw new NotFoundException('Bill not found');

        let newTotal = dto.totalAmount !== undefined ? dto.totalAmount : Number(bill.totalAmount);

        if (dto.allocations !== undefined) {
          // Remove old cost items for this bill
          await tx.vehicleCostItem.deleteMany({ where: { billId: id } });

          let sum = 0;
          if (dto.allocations.length > 0) {
            const vehicleIds = dto.allocations
              .map((a: any) => (a.vehicleId || a.carId)?.trim?.())
              .filter(Boolean);
            const vins = Array.from(new Set(dto.allocations.map((a) => a.vin?.trim?.()))).filter(Boolean);
            const vehicles = await tx.vehicle.findMany({
              where: {
                OR: [
                  ...(vehicleIds.length > 0 ? [{ id: { in: vehicleIds } }] : []),
                  ...(vins.length > 0
                    ? [
                        { vin: { in: vins } },
                        { vin: { in: vins.map((v) => v.toUpperCase()) } },
                        { vin: { in: vins.map((v) => v.toLowerCase()) } },
                        ...vins.map((v) => ({ vin: { contains: v, mode: 'insensitive' as const } })),
                      ]
                    : []),
                ],
              },
              select: { id: true, vin: true },
            });
            const vinMap = new Map<string, string>();
            vehicles.forEach((v) => {
              vinMap.set(v.id, v.id);
              vinMap.set(v.vin.trim().toLowerCase(), v.id);
              vinMap.set(v.vin.toLowerCase(), v.id);
              vinMap.set(v.vin, v.id);
            });

            for (const alloc of dto.allocations) {
              const vId =
                ((alloc as any).vehicleId ? vinMap.get((alloc as any).vehicleId) : null) ||
                (alloc.vin ? vinMap.get(alloc.vin.trim().toLowerCase()) : null);
              if (vId) {
                sum += Number(alloc.amount) || 0;
                let costType = alloc.costType || bill.category;
                const validCategories = new Set(['TAX', 'CLEARANCE', 'TRANSPORT', 'CONTAINER', 'LABOR', 'REPAIR', 'ACCESSORY']);
                if (!validCategories.has(costType as string)) {
                  costType = bill.category;
                }
                await tx.vehicleCostItem.create({
                  data: {
                    vehicleId: vId,
                    costType: costType as CostCategory,
                    amount: Number(alloc.amount) || 0,
                    billId: id,
                    note: alloc.note,
                  },
                });
              }
            }
          }
          if (dto.totalAmount === undefined) {
            newTotal = sum;
          }
        }

        const data: any = {};
        if (dto.supplierId) data.supplierId = dto.supplierId;
        if (dto.paidAmount !== undefined) data.paidAmount = dto.paidAmount;
        if (dto.billDate) data.billDate = new Date(dto.billDate);
        if (dto.description !== undefined) data.description = dto.description;
        data.totalAmount = newTotal;

        return tx.landedCostBill.update({
          where: { id },
          data,
          include: {
            supplier: true,
            costItems: { include: { vehicle: true } },
          },
        });
      });
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      this.logger.error(`Error in updateBill (${id}): ${err?.message}`, err?.stack);
      throw new BadRequestException(err?.message || 'Failed to update landed cost bill.');
    }
  }

  async deleteBill(id: string) {
    try {
      const bill = await this.prisma.landedCostBill.findUnique({
        where: { id },
        include: { costItems: true },
      });
      if (!bill) throw new NotFoundException('Bill not found');
      await this.prisma.vehicleCostItem.deleteMany({ where: { billId: id } });
      return await this.prisma.landedCostBill.delete({ where: { id } });
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      this.logger.error(`Error in deleteBill (${id}): ${err?.message}`, err?.stack);
      throw new BadRequestException(err?.message || 'Failed to delete landed cost bill.');
    }
  }

  async deleteCostItem(id: string) {
    try {
      const item = await this.prisma.vehicleCostItem.findUnique({ where: { id } });
      if (!item) throw new NotFoundException('Cost item not found');
      return await this.prisma.vehicleCostItem.delete({ where: { id } });
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      this.logger.error(`Error in deleteCostItem (${id}): ${err?.message}`, err?.stack);
      throw new BadRequestException(err?.message || 'Failed to delete cost item.');
    }
  }

  // 3. Get landed cost breakdown for a specific vehicle by VIN
  async getVehicleCostBreakdown(vin: string) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { vin },
      include: {
        model: { include: { brand: true } },
        costItems: { include: { bill: { include: { supplier: true } } } },
      },
    });

    if (!vehicle) {
      throw new NotFoundException(`Vehicle with VIN ${vin} not found.`);
    }

    const breakdown = {
      purchaseCost: Number(vehicle.purchaseCost),
      tax: 0,
      clearance: 0,
      transport: 0,
      container: 0,
      labor: 0,
      repair: 0,
      accessory: 0,
      totalLandedCost: Number(vehicle.purchaseCost),
      items: [] as any[],
    };

    for (const item of vehicle.costItems) {
      const amount = Number(item.amount);
      breakdown.totalLandedCost += amount;

      switch (item.costType) {
        case 'TAX':
          breakdown.tax += amount;
          break;
        case 'CLEARANCE':
          breakdown.clearance += amount;
          break;
        case 'TRANSPORT':
          breakdown.transport += amount;
          break;
        case 'CONTAINER':
          breakdown.container += amount;
          break;
        case 'LABOR':
          breakdown.labor += amount;
          break;
        case 'REPAIR':
          breakdown.repair += amount;
          break;
        case 'ACCESSORY':
          breakdown.accessory += amount;
          break;
      }

      breakdown.items.push({
        id: item.id,
        costType: item.costType,
        amount,
        billNumber: item.bill?.billNumber || 'Direct',
        supplierName: item.bill?.supplier.nameKh || item.bill?.supplier.nameEn || 'N/A',
        note: item.note,
        createdAt: item.createdAt.toISOString(),
      });
    }

    return {
      vehicleId: vehicle.id,
      vin: vehicle.vin,
      brand: vehicle.model.brand.name,
      model: vehicle.model.name,
      accessories: breakdown.accessory,
      ...breakdown,
    };
  }

  // 3. Get supplier payments list (matching Screenshot: Supplier payment list)
  async getSupplierPayments() {
    const vehicles = await this.prisma.vehicle.findMany({
      include: {
        model: { include: { brand: true } },
        supplier: true,
        costItems: {
          include: { bill: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return vehicles.map((v, i) => {
      const year = v.arrivalDate ? v.arrivalDate.getFullYear() : v.madeYear;
      const numPart = v.vin.replace(/[^0-9]/g, '').slice(-8) || String(5469224 + i);
      const invoiceNo = `BU${numPart}${year}${i + 1}`;
      const totalPrice = Number(v.purchaseCost);

      const purchaseBill = v.costItems.find((ci) => ci.bill?.billNumber.startsWith('BU'))?.bill;
      const paidAmount = purchaseBill ? Number(purchaseBill.paidAmount) : 0;
      const balance = Math.max(0, totalPrice - paidAmount);

      return {
        id: v.id,
        invoiceNo,
        brand: v.model.brand.name,
        model: v.model.name,
        vin: v.vin,
        supplierName: v.supplier.nameEn || v.supplier.nameKh,
        totalPrice,
        paidAmount,
        balance,
        status: 'Car purchase',
      };
    });
  }

  // 4. Pay supplier payment installment / balance
  async paySupplier(
    vehicleId: string,
    dto: { amount: number; paidDate?: string; comment?: string },
  ) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: vehicleId },
      include: {
        supplier: true,
        costItems: { include: { bill: true } },
      },
    });

    if (!vehicle) {
      throw new NotFoundException('Vehicle record not found.');
    }

    const existingBill = vehicle.costItems.find((ci) => ci.bill)?.bill;
    if (existingBill) {
      return this.prisma.landedCostBill.update({
        where: { id: existingBill.id },
        data: {
          paidAmount: Number(existingBill.paidAmount) + dto.amount,
          description: dto.comment
            ? `${existingBill.description || ''} | ${dto.comment}`
            : existingBill.description,
        },
      });
    }

    // Persist a dedicated purchase bill and link to vehicle cost items
    return this.prisma.$transaction(async (tx) => {
      const bill = await tx.landedCostBill.create({
        data: {
          billNumber: `BU-${vehicle.vin.slice(-6)}-${Date.now().toString().slice(-4)}`,
          supplierId: vehicle.supplierId,
          category: 'TAX',
          totalAmount: vehicle.purchaseCost,
          paidAmount: dto.amount,
          billDate: dto.paidDate ? new Date(dto.paidDate) : new Date(),
          description: dto.comment || 'Vehicle purchase supplier settlement',
        },
      });

      await tx.vehicleCostItem.create({
        data: {
          vehicleId: vehicle.id,
          costType: 'TAX',
          amount: 0,
          billId: bill.id,
          note: 'Supplier purchase invoice settlement',
        },
      });

      return {
        success: true,
        billId: bill.id,
        message: `Payment of $${dto.amount} successfully recorded for vehicle ${vehicle.vin}`,
      };
    });
  }

  // 5. Get spare parts & repairs report (filtered by category REPAIR & ACCESSORY)
  async getPartsAndRepairsReport() {
    const items = await this.prisma.vehicleCostItem.findMany({
      where: {
        costType: { in: ['REPAIR', 'ACCESSORY'] },
      },
      include: {
        vehicle: {
          select: {
            id: true,
            vin: true,
            madeYear: true,
            exteriorColor: true,
            status: true,
            currentBranch: { select: { name: true } },
            model: {
              select: {
                name: true,
                brand: { select: { name: true } },
              },
            },
          },
        },
        bill: {
          include: {
            supplier: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return items.map((item) => ({
      id: item.id,
      costType: item.costType,
      amount: Number(item.amount),
      note: item.note || '-',
      createdAt: item.createdAt.toISOString(),
      billNumber: item.bill?.billNumber || 'N/A',
      billDate: item.bill?.billDate ? item.bill.billDate.toISOString() : item.createdAt.toISOString(),
      supplierName: item.bill?.supplier ? (item.bill.supplier.nameKh || item.bill.supplier.nameEn) : 'ទូទៅ / ជាងខាងក្រៅ',
      vehicleVin: item.vehicle.vin,
      vehicleName: `${item.vehicle.madeYear} ${item.vehicle.model.brand.name} ${item.vehicle.model.name}`,
      vehicleStatus: item.vehicle.status,
      branchName: item.vehicle.currentBranch?.name || 'PHNOM PENH',
    }));
  }
}
