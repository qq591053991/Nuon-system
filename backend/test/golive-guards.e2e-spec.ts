/**
 * 上线前加固（2026-11-30）：
 *   - 生产环境启动自检：弱/公开的 SECRET_KEY、CORS_ORIGINS=*、测试清库接口、示例数据库密码 → 拒绝启动；演示账号/演示读写器密钥 → 启动提醒；
 *   - P1-12 办公端登录会话改为 HttpOnly Cookie（SameSite=Strict），凭 Cookie 的写请求须带 X-Nuon-Client 头（防跨站请求伪造），默认不开放跨域；
 *   - E-R3-3 应收/应付单生成时保存税率快照，修改主数据不追溯改变已生成单据的凭证。
 */
import request from 'supertest';
import { fmtDate, today } from '../src/common/dates';
import { DEMO_PASSWORD } from '../src/seed/seed-base';
import { productionConfigProblems, startupWarnings } from '../src/startup-check';
import { bootApp, SIG } from './harness';

let t: Awaited<ReturnType<typeof bootApp>>;
beforeAll(async () => (t = await bootApp()));
beforeEach(() => t.reset());
afterAll(() => t.close());
const http = () => request(t.app.getHttpServer());

describe('生产环境启动自检', () => {
  const good = { NODE_ENV: 'production', SECRET_KEY: 'f'.repeat(64), DATABASE_URL: 'postgresql://nuon:Xq7-random-db-pass-2026@db:5432/nuon' };

  test('安全配置通过', () => {
    expect(productionConfigProblems(good)).toEqual([]);
    expect(productionConfigProblems({ ...good, CORS_ORIGINS: 'https://mes.example.com' })).toEqual([]);
  });

  test.each([
    [{ SECRET_KEY: '' }, '未设置 SECRET_KEY'],
    [{ SECRET_KEY: '请替换为至少32位的随机字符串' }, '公开的示例'],
    [{ SECRET_KEY: 'please-set-a-long-random-secret-key-in-env-file' }, '公开的示例'],
    [{ SECRET_KEY: 'nuon-dev-secret-key-change-me-in-production-0123456789' }, '公开的示例'],
    [{ SECRET_KEY: 'short-secret' }, '只有 12 位'],
    [{ CORS_ORIGINS: 'https://mes.example.com, *' }, 'CORS_ORIGINS 不能为 *'],
    [{ ENABLE_TEST_RESET: '1' }, 'ENABLE_TEST_RESET'],
    [{ DATABASE_URL: 'postgresql://nuon:nuon_change_me@db:5432/nuon' }, '数据库密码仍是示例值'],
  ])('拒绝启动：%j', (patch, msg) => {
    const problems = productionConfigProblems({ ...good, ...patch });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(msg);
  });

  test('启动提醒：仍有账号使用演示密码、读写器仍用演示密钥（生产）；开发环境不提醒这些', async () => {
    const prod = await startupWarnings(t.db, good);
    expect(prod.find((w) => w.includes('公开的演示密码'))).toContain('qa');
    expect(prod.find((w) => w.includes('演示密钥'))).toContain('RD-RCV-01');
    expect(await startupWarnings(t.db, { NODE_ENV: 'development', SECRET_KEY: good.SECRET_KEY })).toEqual([]);
  });
});

describe('P1-12 办公端会话 HttpOnly Cookie', () => {
  const web = { 'X-Nuon-Client': 'web' };
  const loginWeb = (extra: Record<string, string> = {}) => http().post('/api/auth/login').set({ ...web, ...extra }).send({ username: 'qa', password: DEMO_PASSWORD });
  const sessionCookie = (r: request.Response) => ((r.headers['set-cookie'] as unknown as string[] | undefined) ?? []).find((c) => c.startsWith('nuon_session='));
  const pairOf = async () => sessionCookie(await loginWeb())!.split(';')[0];

  test('网页登录：写入 HttpOnly + SameSite=Strict Cookie，响应体不含令牌；凭 Cookie 可访问接口', async () => {
    const r = await loginWeb();
    expect(r.status).toBe(200);
    expect(r.body.access_token).toBeUndefined();
    expect([r.body.token_type, r.body.user.username]).toEqual(['cookie', 'qa']);
    const c = sessionCookie(r)!;
    expect(c).toMatch(/; HttpOnly/i);
    expect(c).toMatch(/; SameSite=Strict/i);
    expect(c).toMatch(/; Path=\/api/);
    expect(c).not.toMatch(/; Secure/i); // 普通 HTTP 请求不加 Secure，否则浏览器不保存
    const me = await http().get('/api/auth/me').set('Cookie', c.split(';')[0]);
    expect([me.status, me.body.username]).toEqual([200, 'qa']);
  });

  test('防跨站请求伪造：凭 Cookie 的写请求必须带 X-Nuon-Client；解锁续写 Cookie', async () => {
    const pair = await pairOf();
    const forged = await http().post('/api/auth/unlock').set('Cookie', pair).send({ password: DEMO_PASSWORD });
    expect(forged.status).toBe(403);
    expect(forged.body.detail).toContain('防跨站请求伪造');
    const ok = await http().post('/api/auth/unlock').set('Cookie', pair).set(web).send({ password: DEMO_PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.body.access_token).toBeUndefined();
    expect(sessionCookie(ok)).toMatch(/; HttpOnly/i);
  });

  test('接口客户端照旧用 Bearer 令牌；带 Authorization 头时只认该头，不回退到 Cookie', async () => {
    const api = await http().post('/api/auth/login').send({ username: 'qa', password: DEMO_PASSWORD });
    expect(api.body.access_token).toBeTruthy();
    expect(sessionCookie(api)).toBeUndefined();
    const pair = await pairOf();
    expect((await http().get('/api/auth/me').set('Cookie', pair).set('Authorization', 'Bearer ')).status).toBe(401);
    expect((await http().get('/api/auth/me').set('Cookie', pair).set('Authorization', 'Bearer bad.token.value')).status).toBe(401);
    // Bearer 写请求不需要 X-Nuon-Client
    expect((await http().post('/api/auth/unlock').set('Authorization', `Bearer ${api.body.access_token}`).send({ password: DEMO_PASSWORD })).body.access_token).toBeTruthy();
  });

  test('工牌登录（工位操作员）不写 Cookie，只在响应体返回令牌', async () => {
    const u = await t.api.as('admin').ok('post', '/api/system/users', { username: 'newop', full_name: '新操作员', roles: ['operator'], badge_no: 'E9001', generate_password: true });
    const r = await http().post('/api/auth/badge-login').set(web).send({ badge_no: 'E9001', pin: u.temp_pin });
    expect(r.status).toBe(200);
    expect(r.body.access_token).toBeTruthy();
    expect(sessionCookie(r)).toBeUndefined();
  });

  test('退出登录清除 Cookie', async () => {
    const r = await http().post('/api/auth/logout').set(web);
    expect(r.status).toBe(200);
    expect(sessionCookie(r)).toMatch(/Expires=Thu, 01 Jan 1970/);
  });

  test('Secure：经 HTTPS 反向代理（X-Forwarded-Proto: https）自动加；COOKIE_SECURE=1 强制加、=0 不加', async () => {
    expect(sessionCookie(await loginWeb({ 'X-Forwarded-Proto': 'https' }))).toMatch(/; Secure/i);
    try {
      process.env.COOKIE_SECURE = '1';
      expect(sessionCookie(await loginWeb())).toMatch(/; Secure/i);
      process.env.COOKIE_SECURE = '0';
      expect(sessionCookie(await loginWeb({ 'X-Forwarded-Proto': 'https' }))).not.toMatch(/; Secure/i);
    } finally {
      delete process.env.COOKIE_SECURE;
    }
  });

  test('默认不开放跨域：其他网站的请求拿不到跨域许可', async () => {
    const r = await http().get('/api/auth/options').set('Origin', 'https://evil.example.com');
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    const pre = await http().options('/api/auth/login').set('Origin', 'https://evil.example.com').set('Access-Control-Request-Method', 'POST');
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
    expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
  });
});

describe('E-R3-3 应收/应付税率快照', () => {
  test('生成时保存税率与来源；改主数据不影响已生成单据的凭证；红字冲销沿用原税率；没有主数据税率的单位逐个提示', async () => {
    const { api, db } = t;
    const ref = await api.ids();
    const period = fmtDate(today())!.slice(0, 7);
    const latest = (doc_type: string) => db.base.financeDoc.findFirstOrThrow({ where: { doc_type }, orderBy: { id: 'desc' } });
    const voucher = () => api.as('finance').ok('get', '/api/finance/voucher', { period });
    const linesOf = (v: any, no: string) => v.items.filter((x: any) => x.biz_no === no).map((x: any) => [x.account_code, x.debit, x.credit]);

    // 应付：供应商未设税率 → 按系统默认 13%；之后供应商改为 6%，新入库按 6%，旧单仍按 13%
    const sup = await api.find('/api/suppliers', { q: 'S001' });
    const receive = async () => {
      const po = await api.as('buyer').ok('post', '/api/purchase-orders', { supplier_id: sup.id, lines: [{ material_id: ref.m['LED-660-3030'], qty: 1000, unit_price: 0.35 }] });
      await api.as('buyer').ok('post', `/api/purchase-orders/${po.id}/approve`, {});
      await api.as('wh').ok('post', `/api/purchase-orders/${po.id}/receive`, { confirm_placement: true, lines: [{ po_line_id: po.lines[0].id, qty: 1000, location_id: ref.loc['DRY-01'] }] });
      return latest('AP');
    };
    const ap1 = await receive();
    expect([Number(ap1.tax_rate), ap1.tax_rate_source]).toEqual([0.13, 'DEFAULT']);
    await api.as('engineer').ok('put', `/api/suppliers/${sup.id}`, { tax_rate: 0.06 });
    const ap2 = await receive();
    expect([Number(ap2.tax_rate), ap2.tax_rate_source]).toEqual([0.06, 'PARTNER']);

    // 应收：客户设 9%，发货生成应收后改为 13%
    const c2 = await api.find('/api/customers', { q: 'C002' });
    await api.as('sales').ok('put', `/api/customers/${c2.id}`, { tax_rate: 0.09 });
    const sa = ref.m['SA-RL300-LB']; // 半成品（非序列号），期初有库存
    const so = await api.as('sales').ok('post', '/api/sales-orders', { customer_id: c2.id, lines: [{ material_id: sa, qty: 1, unit_price: 109 }] });
    await api.as('sales').ok('post', `/api/sales-orders/${so.id}/confirm`);
    const sh = await api.as('wh').ok('post', '/api/shipments', { so_id: so.id, lines: [{ so_line_id: so.lines[0].id, qty: 1 }] });
    await api.as('wh').ok('post', `/api/shipments/${sh.id}/confirm`);
    const ar = await latest('AR');
    expect([Number(ar.tax_rate), ar.tax_rate_source, Number(ar.amount)]).toEqual([0.09, 'PARTNER', 109]);
    await api.as('sales').ok('put', `/api/customers/${c2.id}`, { tax_rate: 0.13 });

    const v = await voucher();
    expect(linesOf(v, ap1.no)).toEqual([['1403', 309.73, 0], ['2221.01.01', 40.27, 0], ['2202', 0, 350]]); // 13%，未随供应商改为 6%
    expect(linesOf(v, ap2.no)).toEqual([['1403', 330.19, 0], ['2221.01.01', 19.81, 0], ['2202', 0, 350]]); // 6%
    expect(linesOf(v, ar.no)).toEqual([['1122', 109, 0], ['6001', 0, 100], ['2221.01.05', 0, 9]]); // 9%，未随客户改为 13%
    const warn = v.warnings.filter((w: string) => w.includes('没有主数据税率'));
    expect(warn).toHaveLength(1); // 只有 ap1（生成时供应商未设税率）
    expect(warn[0]).toContain(ap1.no);
    expect(warn[0]).toContain('按系统默认税率 13%');

    // 发货冲销：红字应收沿用原单 9%，与原分录相抵
    await api.as('wh').ok('post', `/api/shipments/${sh.id}/reverse`, { reason: '发错客户', signature: SIG });
    const red = await latest('AR');
    expect([Number(red.amount), Number(red.tax_rate), red.tax_rate_source]).toEqual([-109, 0.09, 'PARTNER']);
    const v2 = await voucher();
    expect(linesOf(v2, red.no)).toEqual([['1122', -109, 0], ['6001', 0, -100], ['2221.01.05', 0, -9]]);
    expect(v2.debit_total).toBe(v2.credit_total);
  });
});
