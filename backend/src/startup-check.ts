/**
 * 启动自检（上线防呆）：
 *  - 生产环境（NODE_ENV=production，后端 Docker 镜像默认如此）存在下列配置问题时**拒绝启动**：
 *      · SECRET_KEY 未设置、仍是示例/默认值或太短 —— 登录令牌用它签名，知道它就能伪造任意用户（含 QA 电子签名人）的登录；
 *      · CORS_ORIGINS=* —— 任意网站都可带着用户的登录 Cookie 调用接口；
 *      · ENABLE_TEST_RESET=1 —— 会开放清空数据库的测试接口；
 *      · 数据库密码仍是示例值。
 *  - 数据层面的提醒（仍有账号使用公开演示密码、演示读写器密钥未更换、RFID 模拟读取开启等）只在启动日志中醒目提示，不阻止启动。
 * 非生产环境只提示，不阻止启动。
 */
import { demoPasswordUsers } from './auth/demo';
import type { PrismaService } from './common/prisma.service';
import { config } from './config';
import { hashKey } from './rfid/rfid.service';
import { DEMO_READERS } from './seed/seed-rfid';

/** SECRET_KEY 最少字符数（`openssl rand -hex 32` 生成 64 位） */
export const SECRET_MIN_LENGTH = 32;

/** 代码仓库中公开的 SECRET_KEY 默认值与示例值 */
const PUBLIC_SECRETS = new Set([
  'nuon-dev-secret-key-change-me-in-production-0123456789', // config.ts 开发默认值
  'please-set-a-long-random-secret-key-in-env-file', // 旧版 docker-compose.yml 默认值
  '请替换为至少32位的随机字符串', // .env.example 示例值
]);

/** 文档与示例中出现过的数据库密码 */
const PUBLIC_DB_PASSWORDS = new Set(['nuon_change_me', 'nuon', 'postgres', 'password']);

export const isProduction = (env: NodeJS.ProcessEnv = process.env) => (env.NODE_ENV || '').trim() === 'production';

/** SECRET_KEY 的问题（无问题返回 null） */
export function secretKeyProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = (env.SECRET_KEY || '').trim();
  if (!secret) return '未设置 SECRET_KEY（登录令牌签名密钥）。请在 .env 中设置至少 32 位随机字符串（生成：openssl rand -hex 32）';
  if (PUBLIC_SECRETS.has(secret)) return 'SECRET_KEY 仍是代码仓库中公开的示例/默认值，任何人都能用它伪造登录令牌。请改为随机值（生成：openssl rand -hex 32）';
  const n = [...secret].length;
  if (n < SECRET_MIN_LENGTH) return `SECRET_KEY 只有 ${n} 位，至少需要 ${SECRET_MIN_LENGTH} 位随机字符（生成：openssl rand -hex 32）`;
  return null;
}

/** 数据库连接串中的密码（无法解析时返回 null） */
function dbPassword(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return decodeURIComponent(new URL(url).password);
  } catch {
    return null;
  }
}

/** 生产环境不允许的配置（每条一句中文说明；空数组 = 通过） */
export function productionConfigProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const secret = secretKeyProblem(env);
  if (secret) out.push(secret);
  const cors = (env.CORS_ORIGINS || '').split(',').map((s) => s.trim());
  if (cors.includes('*')) {
    out.push('CORS_ORIGINS 不能为 *（任意网站都能带着登录 Cookie 调用接口）。前端与接口同域部署时留空即可；确需跨域时填写具体地址，如 https://mes.example.com');
  }
  if ((env.ENABLE_TEST_RESET || '').trim() === '1') out.push('ENABLE_TEST_RESET=1 会开放清空数据库的测试接口，生产环境必须删除该变量');
  const pwd = dbPassword(env.DATABASE_URL);
  if (pwd !== null && PUBLIC_DB_PASSWORDS.has(pwd)) {
    out.push(
      '数据库密码仍是示例值。请在 .env 中设置强密码 DB_PASSWORD（≥ 16 位随机）；数据库已初始化过的，还须执行 ' +
        "ALTER ROLE nuon PASSWORD '新密码'（docker compose exec db psql -U nuon -d nuon），见 docs/operations.md §6",
    );
  }
  return out;
}

/** 启动时的提醒（不阻止启动）：生产环境检查演示账号、演示读写器密钥等；开发环境只提示默认密钥 */
export async function startupWarnings(db: PrismaService, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const out: string[] = [];
  if (!isProduction(env)) {
    if (secretKeyProblem(env)) out.push('正在使用默认或过短的 SECRET_KEY（开发环境可以）；生产环境（NODE_ENV=production）会拒绝启动');
    return out;
  }
  const demo = await demoPasswordUsers(db, { activeOnly: true });
  if (demo.length) {
    out.push(`仍有 ${demo.length} 个启用账号使用公开的演示密码（${demo.map((u) => u.username).join('、')}）。正式环境请在“用户与角色”中停用或重置这些账号`);
  }
  const demoMode = config.demoMode;
  if (demoMode === '1' || demoMode === 'true') out.push('DEMO_MODE=1：登录页会显示演示账号和演示密码，正式环境请设为 0');
  const readers = await db.base.rfidReader.findMany({
    where: { is_active: true, key_hash: { in: DEMO_READERS.map((r) => hashKey(r[10])) } },
    select: { code: true },
    orderBy: { code: 'asc' },
  });
  if (readers.length) {
    out.push(`${readers.length} 台 RFID 读写器仍使用公开的演示密钥（${readers.map((r) => r.code).join('、')}）。请在“RFID 作业台 → 读写器管理”逐台重新生成`);
  }
  if (config.rfid.simulate) out.push('RFID_SIMULATE=1：页面上可以模拟读取标签（不经过读写器），正式环境请设为 0');
  return out;
}
