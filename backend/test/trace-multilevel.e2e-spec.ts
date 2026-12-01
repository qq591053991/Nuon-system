/**
 * 多级追溯：LED 批次 → 半成品灯板工单（非序列号）→ 灯板批次 → 整机工单 → 序列号 → 客户；反向逐级展开到 LED 批次。
 * 按批发货：灯板当备件直接卖出（不带序列号），按发货明细的批号计入召回范围。
 */
import { Api, bootApp, SIG } from './harness';

type Ref = Awaited<ReturnType<Api['ids']>>;

const GOOD_VALUES: Record<number, Record<string, number>> = {
  20: { WL_RED: 660, WL_NIR: 850, IRR: 50 },
  30: { AGE_H: 4, IRR_DROP: 1.2 },
  40: { HIPOT: 1.1, EARTH_LK: 120, PAT_LK: 20 },
};

function report(api: Api, sn: string, seq: number, ref: Ref) {
  const eq = ({ 20: ref.eq['EQ-SPEC-01'], 30: ref.eq['EQ-AGING-01'], 40: ref.eq['EQ-SAFE-01'] } as Record<number, number>)[seq] ?? null;
  const body: Record<string, unknown> = { sn, seq, values: GOOD_VALUES[seq] ?? {}, equipment_id: eq };
  if (seq === 60) body.key_parts = [{ lot_no: 'HY2609A' }];
  return api.as('op1').ok('post', '/api/mes/report', body);
}

describe('多级追溯（半成品）', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  beforeAll(async () => (t = await bootApp()));
  beforeEach(() => t.reset());
  afterAll(() => t.close());

  test('LED 批次经灯板批次追到整机与客户；整机反向展开到 LED 批次；灯板备件按批发货计入', async () => {
    const { api } = t;
    const ref = await api.ids();

    // 1) 半成品灯板工单：领 LED（期初批 JG2609-660A）→ 批量报工 → 入库 → 放行
    let sa = await api.as('pmc').ok('post', '/api/work-orders', { material_id: ref.m['SA-RL300-LB'], planned_qty: 3 });
    sa = await api.as('pmc').ok('post', `/api/work-orders/${sa.id}/release`);
    const saIssue = await api.as('wh').ok('post', `/api/work-orders/${sa.id}/issues`, {});
    expect(saIssue.lines.find((l: any) => l.material_code === 'LED-660-3030').lot_no).toBe('JG2609-660A');
    await api.as('wh').ok('post', `/api/issues/${saIssue.id}/confirm`);
    await api.as('op1').ok('post', `/api/work-orders/${sa.id}/report-batch`, { seq: 10, good_qty: 3 });
    await api.as('op1').ok('post', `/api/work-orders/${sa.id}/report-batch`, { seq: 20, good_qty: 3 });
    await api.as('wh').ok('post', `/api/work-orders/${sa.id}/fg-receipt`, { location_id: ref.loc['LINE-01'] });
    await api.as('qa').ok('post', `/api/work-orders/${sa.id}/dhr/release`, { approve: true, signature: SIG });
    const saStock = (await api.ok('get', '/api/stock', { lot_no: sa.lot_no })).items.find((s: any) => s.status === 'AVAILABLE');
    expect(saStock.qty).toBe(3);

    // 2) 整机工单（销售订单生成）：灯板指定用新批次，其余按 FEFO
    const so = await api.as('sales').find('/api/sales-orders', { q: 'LUM-PO-26-118' });
    const res0 = await api.as('pmc').ok('post', `/api/sales-orders/${so.id}/create-work-orders`);
    let wo = await api.find('/api/work-orders', { q: res0.work_orders[0] });
    await api.as('pmc').ok('put', `/api/work-orders/${wo.id}`, { material_id: wo.material_id, planned_qty: 2 });
    wo = await api.as('pmc').ok('post', `/api/work-orders/${wo.id}/release`);
    const i1 = await api.as('wh').ok('post', `/api/work-orders/${wo.id}/issues`, {
      lines: [{ material_id: ref.m['SA-RL300-LB'], stock_id: saStock.id, qty: 2 }],
    });
    await api.as('wh').ok('post', `/api/issues/${i1.id}/confirm`);
    const i2 = await api.as('wh').ok('post', `/api/work-orders/${wo.id}/issues`, {});
    expect(i2.lines.some((l: any) => l.material_code === 'SA-RL300-LB')).toBe(false);
    await api.as('wh').ok('post', `/api/issues/${i2.id}/confirm`);
    const sns: string[] = (await api.ok('get', `/api/work-orders/${wo.id}/serials`)).map((s: any) => s.sn);
    for (const sn of sns) for (const seq of [10, 20, 30, 40, 50, 60]) await report(api, sn, seq, ref);
    await api.as('wh').ok('post', `/api/work-orders/${wo.id}/fg-receipt`, { location_id: ref.loc['FG-01'] });
    await api.as('qa').ok('post', `/api/work-orders/${wo.id}/dhr/release`, { approve: true, signature: SIG });
    const soDetail = await api.as('sales').ok('get', `/api/sales-orders/${so.id}`);
    const sh = await api.as('wh').ok('post', '/api/shipments', { so_id: so.id, lines: [{ so_line_id: soDetail.lines[0].id, qty: 2 }] });
    await api.as('wh').ok('post', `/api/shipments/${sh.id}/confirm`);

    // 3) 正向：LED 批次 → 灯板工单（第 1 级）→ 整机工单（第 2 级，经灯板批次）→ 2 台已发货
    const lot = await api.ok('get', '/api/trace/lot', { material_code: 'LED-660-3030', lot_no: 'JG2609-660A' });
    const byId = new Map(lot.work_orders.map((w: any) => [w.id, w]));
    expect(byId.get(sa.id)).toMatchObject({ level: 1, relation: 'CONSUMED', via_lot_no: null });
    expect(byId.get(wo.id)).toMatchObject({ level: 2, relation: 'CONSUMED', via_material_code: 'SA-RL300-LB', via_lot_no: sa.lot_no, issued_qty: 2 });
    expect(lot.serials.map((s: any) => s.sn).sort()).toEqual([...sns].sort());
    expect(lot.serials.every((s: any) => s.level === 2 && s.via_lot_no === sa.lot_no)).toBe(true);
    expect(lot.summary).toMatchObject({ shipped: 2, customers: 1, levels: 2 });
    expect(lot.customers[0].customer_name).toBe('Lumina Health Inc.');
    // 下游批次：灯板批次还剩 1 块在库（召回时一并冻结），整机批次已全部发出
    const derived = new Map(lot.derived_lots.map((d: any) => [d.material_code, d]));
    expect(derived.get('SA-RL300-LB')).toMatchObject({ level: 1, lot_no: sa.lot_no, wo_id: sa.id, stock_qty: 1 });
    expect(derived.get('FG-RL300')).toMatchObject({ level: 2, lot_no: wo.lot_no, wo_id: wo.id, stock_qty: 0 });
    expect(lot.summary.derived_stock_qty).toBe(1);

    // 直接查灯板批次：生产它的工单 + 领用它的整机工单
    const saLot = await api.ok('get', '/api/trace/lot', { material_code: 'SA-RL300-LB', lot_no: sa.lot_no });
    expect(saLot.work_orders.map((w: any) => [w.id, w.level, w.relation])).toEqual([[wo.id, 1, 'CONSUMED'], [sa.id, 1, 'PRODUCED']]);
    expect(saLot.summary.shipped).toBe(2);

    // 4) 反向：整机序列号 → 灯板批次（自制，第 1 级）→ 灯板所用 LED 批次（第 2 级）
    const tr = await api.ok('get', `/api/trace/serial/${sns[0]}`);
    const saRow = tr.materials.find((m: any) => m.material_code === 'SA-RL300-LB');
    expect(saRow).toMatchObject({ level: 1, lot_no: sa.lot_no, wo_no: wo.no, receipt_type: 'PRODUCTION' });
    expect(saRow.produced_by).toEqual([{ id: sa.id, no: sa.no }]);
    const led = tr.materials.find((m: any) => m.material_code === 'LED-660-3030');
    expect(led).toMatchObject({ level: 2, lot_no: 'JG2609-660A', wo_no: sa.no, parent_material_code: 'SA-RL300-LB', parent_lot_no: sa.lot_no });
    // 平铺顺序：灯板行之后紧跟它的下级物料
    const idx = tr.materials.indexOf(tr.materials.find((m: any) => m.material_code === 'SA-RL300-LB'));
    expect(tr.materials[idx + 1].level).toBe(2);
    expect(tr.materials.filter((m: any) => m.level === 1).every((m: any) => m.wo_no === wo.no)).toBe(true);
    // 整机按序列号发货，不重复计入按批发货
    expect(lot.lot_shipments).toEqual([]);

    // 5) 灯板当备件卖给另一客户（不带序列号，按批发货）：期初批 30 块 + 新批剩下的 1 块
    const c2 = await api.find('/api/customers', { q: 'C002' });
    let so2 = await api.as('sales').ok('post', '/api/sales-orders', { customer_id: c2.id, lines: [{ material_id: ref.m['SA-RL300-LB'], qty: 31, unit_price: 95 }] });
    so2 = await api.as('sales').ok('post', `/api/sales-orders/${so2.id}/confirm`);
    const so2d = await api.as('sales').ok('get', `/api/sales-orders/${so2.id}`);
    let sh2 = await api.as('wh').ok('post', '/api/shipments', { so_id: so2.id, tracking_no: 'SF-SPARE-01', lines: [{ so_line_id: so2d.lines[0].id, qty: 31 }] });
    expect(sh2.lines.map((l: any) => [l.lot_no, l.qty]).sort()).toEqual([[sa.lot_no, 1], ['SA260920', 30]].sort());
    sh2 = await api.as('wh').ok('post', `/api/shipments/${sh2.id}/confirm`);

    const lot2 = await api.ok('get', '/api/trace/lot', { material_code: 'LED-660-3030', lot_no: 'JG2609-660A' });
    // 只有含本批次 LED 的灯板批次计入（期初批 SA260920 与本批次无关）
    expect(lot2.lot_shipments).toHaveLength(1);
    expect(lot2.lot_shipments[0]).toMatchObject({
      level: 1, material_code: 'SA-RL300-LB', lot_no: sa.lot_no, qty: 1, uom: 'PCS', shipment_no: sh2.no, customer_name: c2.name, tracking_no: 'SF-SPARE-01',
    });
    expect(lot2.summary).toMatchObject({ shipped: 2, customers: 2, lot_shipments: 1, derived_stock_qty: 0 });
    const cs = new Map(lot2.customers.map((c: any) => [c.customer_name, c]));
    expect(cs.get('Lumina Health Inc.')).toMatchObject({ qty: 2, lot_lines: 0 });
    expect(cs.get(c2.name)).toMatchObject({ qty: 0, lot_lines: 1 });

    // 直接查灯板批次：本批次（第 0 级）按批发货
    const saLot2 = await api.ok('get', '/api/trace/lot', { material_code: 'SA-RL300-LB', lot_no: sa.lot_no });
    expect(saLot2.lot_shipments.map((s: any) => [s.level, s.lot_no, s.qty])).toEqual([[0, sa.lot_no, 1]]);
    expect(saLot2.summary.customers).toBe(2);

    // 发货冲销后不再计入
    await api.as('wh').ok('post', `/api/shipments/${sh2.id}/reverse`, { reason: '测试冲销', signature: SIG });
    const lot3 = await api.ok('get', '/api/trace/lot', { material_code: 'LED-660-3030', lot_no: 'JG2609-660A' });
    expect(lot3.lot_shipments).toEqual([]);
    expect(lot3.summary.customers).toBe(1);
  });
});
