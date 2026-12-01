/**
 * 追溯：
 *   反向追溯（序列号 → 工单/批号 → 所用物料批次/供应商/IQC → 每道工序的操作人、设备、测试数据 → 发货）；
 *   正向追溯（物料批次 → 来料 → 领用到哪些工单 → 产出哪些序列号 → 发给了哪些客户），用于召回范围评估。
 *   不带序列号的产品（如半成品备件）按发货明细上的批号计入召回范围。
 *
 * 多级：自制半成品的批号就是其工单的生产批号。
 *   反向时，物料批次若由本厂工单生产，继续列出该工单所用的物料批次（逐级展开）；
 *   正向时，领用本批次的工单产出的批次若又被其他工单领用，继续往下找，直到成品序列号和客户。
 */
import { Injectable } from '@nestjs/common';
import { BizError } from '../common/errors';
import { EPS, round } from '../common/num';

/** 退料单（RETURN）冲减领用数量 */
const signed = (ln: { qty: number; issue: { issue_type: string } }) => (ln.issue.issue_type === 'RETURN' ? -ln.qty : ln.qty);
import { like } from '../common/paginate';
import type { Tx } from '../common/prisma.service';
import { keyPartRows } from '../mes/key-parts';

const partnerName = (rc: { supplier?: { name: string } | null; customer?: { name: string } | null }) =>
  rc.supplier ? rc.supplier.name : rc.customer?.name ?? null;

const lotKey = (materialId: number, lotNo: string) => `${materialId}\u0000${lotNo}`;

/** 正向追溯中一个受影响的工单：level 1 = 直接领用（或本批号就是它的生产批），2+ = 经由下游半成品批次间接使用 */
interface WoHit {
  wo_id: number;
  level: number;
  relation: 'CONSUMED' | 'PRODUCED';
  qty: number;
  via: { material_code: string; material_name: string; lot_no: string } | null;
}

@Injectable()
export class TraceService {
  /**
   * 领用了某物料批次的工单及净领用量：领料 − 退料 + 返工换件补领（REWORK_ISSUE，关联 NCR → 工单）。
   * 已全部退回的工单不受影响，不计入（召回范围不应扩大）。
   */
  private async consumersOf(tx: Tx, materialId: number, lotNo: string): Promise<Map<number, number>> {
    const woQty = new Map<number, number>();
    const issued = await tx.materialIssueLine.findMany({
      where: { material_id: materialId, lot_no: lotNo, issue: { status: 'CONFIRMED' } }, orderBy: { id: 'asc' }, include: { issue: true },
    });
    for (const ln of issued) woQty.set(ln.issue.wo_id, round((woQty.get(ln.issue.wo_id) ?? 0) + signed(ln), 4));
    for (const [wid, q] of woQty) if (q <= EPS) woQty.delete(wid);
    const reworkMoves = await tx.stockMove.findMany({ where: { material_id: materialId, lot_no: lotNo, move_type: 'REWORK_ISSUE', ref_type: 'NCR' }, orderBy: { id: 'asc' } });
    const reworkNcrIds = [...new Set(reworkMoves.map((mv) => mv.ref_id).filter((x): x is number => !!x))];
    const ncrWo = new Map(
      (reworkNcrIds.length ? await tx.ncr.findMany({ where: { id: { in: reworkNcrIds } }, select: { id: true, wo_id: true } }) : []).map((n) => [n.id, n.wo_id]),
    );
    for (const mv of reworkMoves) {
      const wid = mv.ref_id ? ncrWo.get(mv.ref_id) : null;
      if (wid) woQty.set(wid, round((woQty.get(wid) ?? 0) + mv.qty, 4));
    }
    return woQty;
  }

  /** 生产出该批号的工单（自制半成品/成品：入库批号 = 工单生产批号） */
  private producersOf(tx: Tx, materialId: number, lotNo: string) {
    if (!lotNo) return Promise.resolve([]);
    return tx.workOrder.findMany({ where: { material_id: materialId, lot_no: lotNo }, orderBy: { id: 'asc' }, select: { id: true, no: true } });
  }

  /**
   * 工单实际领用的物料批次（含来料单、供应商、IQC 结论），平铺返回：
   * 自制批次的下一行起是生产它的工单所用的批次（level + 1），依次逐级展开。
   */
  private async woMaterials(tx: Tx, wo: { id: number; no: string }, level = 1, seen = new Set<number>([wo.id]), parent: Record<string, any> | null = null) {
    const rows = new Map<string, Record<string, any>>();
    const lines = await tx.materialIssueLine.findMany({
      where: { issue: { wo_id: wo.id, status: 'CONFIRMED' } }, orderBy: { id: 'asc' }, include: { material: true, issue: true },
    });
    for (const ln of lines) {
      const k = lotKey(ln.material_id, ln.lot_no);
      let r = rows.get(k);
      if (!r) {
        r = {
          material_id: ln.material_id, material_code: ln.material.code, material_name: ln.material.name, category: ln.material.category,
          lot_no: ln.lot_no, qty: 0, customer_supplied: !!ln.owner_customer_id,
          level, wo_id: wo.id, wo_no: wo.no, parent_material_code: parent?.material_code ?? null, parent_lot_no: parent?.lot_no ?? null,
          produced_by: [] as { id: number; no: string }[],
        };
        rows.set(k, r);
      }
      r.qty = round(r.qty + signed(ln), 4);
    }
    // 已全部退回的批次没有用到产品上，不计入追溯
    for (const [k, r] of rows) if (r.qty <= EPS) rows.delete(k);
    const out: Record<string, any>[] = [];
    for (const r of rows.values()) {
      const rl = await tx.receiptLine.findFirst({
        where: { material_id: r.material_id, lot_no: r.lot_no }, orderBy: { id: 'asc' },
        include: { receipt: { include: { supplier: true, customer: true } } },
      });
      if (rl) {
        Object.assign(r, {
          receipt_no: rl.receipt.no, receipt_type: rl.receipt.receipt_type, receipt_date: rl.receipt.receipt_date,
          supplier_name: partnerName(rl.receipt), supplier_lot: rl.supplier_lot,
        });
      }
      const insp = await tx.inspection.findFirst({ where: { material_id: r.material_id, lot_no: r.lot_no }, orderBy: { id: 'desc' } });
      if (insp) Object.assign(r, { iqc_no: insp.no, iqc_status: insp.status });
      const producers = (await this.producersOf(tx, r.material_id, r.lot_no)).filter((p) => p.id !== wo.id);
      r.produced_by = producers;
      out.push(r);
      for (const p of producers) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(...(await this.woMaterials(tx, p, level + 1, seen, r)));
      }
    }
    return out;
  }

  async traceSerial(tx: Tx, snText: string) {
    const sn = await tx.serialNumber.findUnique({ where: { sn: (snText || '').trim() }, include: { release: true } });
    if (!sn) throw new BizError(`序列号 ${snText} 不存在`);
    const wo = await tx.workOrder.findUniqueOrThrow({
      where: { id: sn.wo_id }, include: { material: true, customer: true, sales_order: true, bom: true, routing: true },
    });
    const recs = await tx.operationRecord.findMany({
      where: { sn_id: sn.id }, orderBy: { id: 'asc' }, include: { equipment: true, values: { orderBy: { id: 'asc' } } },
    });
    // 关键件：装配绑定 + 返工换件（拆下/装上，关联 NCR）
    const kps = await keyPartRows(tx, { sn_id: sn.id });
    const sh = sn.shipment_id
      ? await tx.shipment.findUnique({ where: { id: sn.shipment_id }, include: { customer: true, sales_order: true } })
      : null;
    const ncrs = await tx.ncr.findMany({ where: { sn: sn.sn }, orderBy: { id: 'asc' } });
    return {
      serial: {
        sn: sn.sn, udi: sn.udi, status: sn.status, lot_no: sn.lot_no, completed_at: sn.completed_at, shipped_at: sn.shipped_at,
        // 放行批（DHR 分批放行）：release_status = RELEASED 才能发货
        release_no: sn.release?.no ?? null, release_status: sn.release?.status ?? null,
        released_at: sn.release?.released_at ?? null, released_by: sn.release?.released_by ?? null,
      },
      product: { code: wo.material.code, name: wo.material.name, model: wo.material.model, registration_no: wo.material.registration_no },
      work_order: {
        id: wo.id, no: wo.no, lot_no: wo.lot_no, customer_name: wo.customer?.name ?? null, so_no: wo.sales_order?.no ?? null,
        dhr_status: wo.dhr_status, bom_version: wo.bom?.version ?? null, routing_version: wo.routing?.version ?? null,
      },
      materials: await this.woMaterials(tx, wo),
      key_parts: kps.map((k) => ({
        material_code: k.material_code, material_name: k.material_name, lot_no: k.lot_no, part_sn: k.part_sn, ts: k.ts,
        action: k.action, action_text: k.action_text, ncr_no: k.ncr_no, operator_name: k.operator_name, remark: k.remark,
      })),
      records: recs.map((r) => ({
        ts: r.ts, seq: r.seq, op_name: r.op_name, result: r.result, operator_name: r.operator_name,
        equipment_code: r.equipment?.code ?? null, is_rework: r.is_rework,
        values: r.values.map((v) => ({ name: v.name, value: v.value, unit: v.unit, lower: v.lower, upper: v.upper, result: v.result })),
      })),
      ncrs: ncrs.map((n) => ({ no: n.no, description: n.description, status: n.status, disposition: n.disposition })),
      shipment: sh
        ? { no: sh.no, ship_date: sh.ship_date, customer_name: sh.customer?.name ?? null, so_no: sh.sales_order?.no ?? null, carrier: sh.carrier, tracking_no: sh.tracking_no }
        : null,
    };
  }

  async traceLot(tx: Tx, materialCode: string, lotNoRaw: string) {
    const m = await tx.material.findUnique({ where: { code: (materialCode || '').trim() } });
    if (!m) throw new BizError(`物料 ${materialCode} 不存在`);
    const lotNo = (lotNoRaw || '').trim();
    const receipts = [];
    const rls = await tx.receiptLine.findMany({
      where: { material_id: m.id, lot_no: lotNo }, orderBy: { id: 'asc' }, include: { receipt: { include: { supplier: true, customer: true } } },
    });
    for (const rl of rls) {
      const insp = rl.inspection_id ? await tx.inspection.findUnique({ where: { id: rl.inspection_id } }) : null;
      receipts.push({
        receipt_no: rl.receipt.no, receipt_type: rl.receipt.receipt_type, receipt_date: rl.receipt.receipt_date,
        partner_name: partnerName(rl.receipt), qty: rl.qty, supplier_lot: rl.supplier_lot,
        iqc_no: insp?.no ?? null, iqc_status: insp?.status ?? null,
      });
    }
    const stockOf = async (materialId: number, lot: string) =>
      (await tx.stock.findMany({ where: { material_id: materialId, lot_no: lot, qty: { gt: EPS } }, orderBy: { id: 'asc' }, include: { location: true } }))
        .map((s) => ({ location_code: s.location?.code ?? null, status: s.status, qty: s.qty }));
    const stock = await stockOf(m.id, lotNo);

    // 第 1 级：领用本批次的工单（含返工换件补领）；该批号本身就是成品/半成品生产批时，生产它的工单也算
    const hits = new Map<number, WoHit>();
    for (const [wid, qty] of await this.consumersOf(tx, m.id, lotNo)) hits.set(wid, { wo_id: wid, level: 1, relation: 'CONSUMED', qty, via: null });
    for (const wo of await this.producersOf(tx, m.id, lotNo)) {
      if (!hits.has(wo.id)) hits.set(wo.id, { wo_id: wo.id, level: 1, relation: 'PRODUCED', qty: 0, via: null });
    }

    // 逐级往下：受影响工单产出的批次（自制半成品）又被哪些工单领用 → 直到不再被领用（成品）
    const loadWo = (id: number) => tx.workOrder.findUniqueOrThrow({ where: { id }, include: { material: true } });
    const woCache = new Map<number, Awaited<ReturnType<typeof loadWo>>>();
    const getWo = async (id: number) => {
      if (!woCache.has(id)) woCache.set(id, await loadWo(id));
      return woCache.get(id)!;
    };
    const seenLots = new Set<string>([lotKey(m.id, lotNo)]);
    const derivedLots = [];
    const queue = [...hits.values()];
    while (queue.length) {
      const h = queue.shift()!;
      const wo = await getWo(h.wo_id);
      if (!wo.lot_no) continue;
      const k = lotKey(wo.material_id, wo.lot_no);
      if (seenLots.has(k)) continue;
      seenLots.add(k);
      const lotStock = await stockOf(wo.material_id, wo.lot_no);
      derivedLots.push({
        level: h.level, material_id: wo.material_id, material_code: wo.material.code, material_name: wo.material.name, category: wo.material.category,
        uom: wo.material.uom, lot_no: wo.lot_no, wo_id: wo.id, wo_no: wo.no, stock_qty: round(lotStock.reduce((s, x) => s + x.qty, 0), 4), stock: lotStock,
      });
      for (const [wid, qty] of await this.consumersOf(tx, wo.material_id, wo.lot_no)) {
        if (hits.has(wid)) continue;
        const next: WoHit = {
          wo_id: wid, level: h.level + 1, relation: 'CONSUMED', qty,
          via: { material_code: wo.material.code, material_name: wo.material.name, lot_no: wo.lot_no },
        };
        hits.set(wid, next);
        queue.push(next);
      }
    }

    // 关键件：装配绑定/返工装上 = 该台含此批次；返工拆下 = 已从该台拆除
    const kpRows = await tx.keyPartBinding.findMany({ where: { material_id: m.id, lot_no: lotNo }, select: { sn_id: true, action: true } });
    const kpSns = new Set(kpRows.filter((k) => k.action !== 'REMOVE').map((k) => k.sn_id));
    const kpRemoved = new Set(kpRows.filter((k) => k.action === 'REMOVE').map((k) => k.sn_id));
    const shipments = new Map<number, any>();
    const getShipment = async (id: number) => {
      if (!shipments.has(id)) shipments.set(id, await tx.shipment.findUnique({ where: { id }, include: { customer: true } }));
      return shipments.get(id);
    };
    const workOrders = [];
    const serials = [];
    // 涉及客户：按序列号发出的台数 + 按批发出的笔数
    const customers = new Map<string | null, { qty: number; lot_lines: number }>();
    const bump = (name: string | null, k: 'qty' | 'lot_lines') => {
      const c = customers.get(name) ?? { qty: 0, lot_lines: 0 };
      c[k] += 1;
      customers.set(name, c);
    };
    for (const h of hits.values()) {
      const wo = await getWo(h.wo_id);
      const sns = await tx.serialNumber.findMany({ where: { wo_id: wo.id }, orderBy: { sn: 'asc' }, include: { location: true } });
      workOrders.push({
        id: wo.id, no: wo.no, lot_no: wo.lot_no, product_code: wo.material.code, product_name: wo.material.name,
        issued_qty: h.qty, status: wo.status, serial_count: sns.length, shipped_count: sns.filter((s) => s.status === 'SHIPPED').length,
        level: h.level, relation: h.relation,
        via_material_code: h.via?.material_code ?? null, via_material_name: h.via?.material_name ?? null, via_lot_no: h.via?.lot_no ?? null,
      });
      for (const s of sns) {
        const sh = s.shipment_id ? await getShipment(s.shipment_id) : null;
        const customerName: string | null = sh ? sh.customer?.name ?? null : null;
        if (sh) bump(customerName, 'qty');
        // 召回清单：UDI、生产批号、在厂库位、收货客户及联系人
        serials.push({
          sn: s.sn, udi: s.udi, lot_no: s.lot_no ?? wo.lot_no, product_code: wo.material.code, product_name: wo.material.name,
          wo_no: wo.no, status: s.status, key_part_bound: kpSns.has(s.id), key_part_removed: kpRemoved.has(s.id),
          level: h.level, via_material_code: h.via?.material_code ?? null, via_lot_no: h.via?.lot_no ?? null,
          location_code: s.location?.code ?? null,
          shipment_no: sh?.no ?? null, customer_name: customerName, ship_date: sh?.ship_date ?? null,
          customer_contact: sh?.customer?.contact ?? null, customer_phone: sh?.customer?.phone ?? null,
          customer_email: sh?.customer?.email ?? null, customer_country: sh?.customer?.country ?? null, customer_address: sh?.customer?.address ?? null,
          tracking_no: sh?.tracking_no ?? null,
        });
      }
    }
    // 按批发货（不带序列号的产品，如半成品备件）：本批次及下游批次直接发给客户的发货明细。
    // 带序列号的发货明细已按序列号计入上面的清单，这里不重复。
    const lotShipments = [];
    const shipLots = [
      ...(lotNo ? [{ level: 0, material_id: m.id, material_code: m.code, material_name: m.name, uom: m.uom, lot_no: lotNo }] : []),
      ...derivedLots,
    ];
    for (const l of shipLots) {
      const lines = await tx.shipmentLine.findMany({
        where: { material_id: l.material_id, lot_no: l.lot_no, OR: [{ serials: null }, { serials: '' }], shipment: { status: 'SHIPPED' } },
        orderBy: { id: 'asc' }, include: { shipment: { include: { customer: true, sales_order: true } } },
      });
      for (const ln of lines) {
        const sh = ln.shipment;
        const c = sh.customer;
        bump(c?.name ?? null, 'lot_lines');
        lotShipments.push({
          level: l.level, material_code: l.material_code, material_name: l.material_name, uom: l.uom, lot_no: l.lot_no, qty: ln.qty,
          shipment_no: sh.no, ship_date: sh.ship_date, so_no: sh.sales_order?.no ?? null, tracking_no: sh.tracking_no,
          customer_name: c?.name ?? null, customer_contact: c?.contact ?? null, customer_phone: c?.phone ?? null,
          customer_email: c?.email ?? null, customer_country: c?.country ?? null, customer_address: c?.address ?? null,
        });
      }
    }
    return {
      material: { code: m.code, name: m.name, spec: m.spec }, lot_no: lotNo, receipts, stock, work_orders: workOrders, serials,
      derived_lots: derivedLots.map(({ material_id: _mid, ...rest }) => rest),
      lot_shipments: lotShipments,
      customers: [...customers].map(([customer_name, c]) => ({ customer_name, qty: c.qty, lot_lines: c.lot_lines })),
      summary: {
        work_orders: workOrders.length, serials: serials.length, shipped: serials.filter((s) => s.shipment_no).length, customers: customers.size,
        lot_shipments: lotShipments.length,
        levels: workOrders.reduce((mx, w) => Math.max(mx, w.level), 0),
        derived_stock_qty: round(derivedLots.reduce((s, x) => s + x.stock_qty, 0), 4),
      },
    };
  }
}
