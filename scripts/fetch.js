// 上游拉取 + 校验 + 缓存回退（零依赖，Node 18+）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'sources');
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'sources.json'), 'utf8'));
if (!fs.existsSync(SRC_DIR)) fs.mkdirSync(SRC_DIR, { recursive: true });

const UA = 'Mozilla/5.0 (compatible; L1-GKD-Updater/1.0)';
const TIMEOUT_MS = 45000;

function parseJson5(text) {
  // JSON5 是 JS 对象字面量子集，用 vm 沙箱解析，禁止 require/process
  const stripped = text.replace(/^\s*\/\/[^\n]*\n/, '');
  const ctx = Object.create(null);
  vm.createContext(ctx);
  return vm.runInContext('(' + stripped + ')', ctx, { timeout: 5000 });
}

function validate(d, cfg) {
  if (!d || typeof d !== 'object') return '解析结果不是对象';
  if (d.id !== cfg.id) return `id 不符: 期望 ${cfg.id}, 实得 ${d.id}`;
  if (!Array.isArray(d.apps)) return 'apps 不是数组';
  if (d.apps.length < cfg.minApps) return `apps 过少: ${d.apps.length} < ${cfg.minApps}`;
  // 单源相对基线暴跌 >40% → 视为异常，拒绝采用（防上游悄悄缩水/坏数据）
  if (cfg.baselineApps && d.apps.length < cfg.baselineApps * 0.6) {
    return `apps 较基线暴跌: ${d.apps.length} < ${cfg.baselineApps} 的60%`;
  }
  return null;
}

async function download(url, cfg) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept': 'application/json,text/plain,*/*' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) throw new Error('文件过小: ' + buf.length + ' bytes');
  if (buf.length > cfg.maxBytes) throw new Error('文件过大: ' + buf.length + ' bytes');
  return buf.toString('utf8');
}

(async () => {
  const report = { time: new Date().toISOString(), sources: [], updated: 0, fallback: 0, failed: 0 };

  for (const cfg of CFG) {
    const cacheFile = path.join(SRC_DIR, cfg.key + '.json');
    const hasCache = fs.existsSync(cacheFile);
    let ok = false, usedUrl = '', reason = '', data = null, apps = 0, ver = null;

    for (const url of cfg.urls) {
      try {
        const text = await download(url, cfg);
        const d = parseJson5(text);
        const err = validate(d, cfg);
        if (err) throw new Error(err);
        data = d; apps = d.apps.length; ver = d.version; usedUrl = url; ok = true;
        break;
      } catch (e) {
        reason = e.message.slice(0, 200);
      }
    }

    if (ok) {
      // 原子写入：先写临时文件再改名，避免半截文件污染缓存
      const tmp = cacheFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, cacheFile);
      report.updated++;
    } else if (hasCache) {
      // 下载/校验失败 → 用上次缓存的好数据，绝不让坏数据覆盖
      try {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        apps = (cached.apps || []).length; ver = cached.version;
        report.fallback++;
      } catch (e) {
        reason += ' | 缓存也损坏: ' + e.message.slice(0, 100);
        ok = false;
      }
    } else {
      report.failed++;
    }

    report.sources.push({
      key: cfg.key, id: cfg.id,
      status: ok ? 'updated' : (hasCache ? 'fallback' : 'failed'),
      url: usedUrl || cfg.urls[0], reason: ok ? '' : reason,
      apps, version: ver, usedCache: !ok && hasCache,
    });
    console.log(`[${ok ? 'OK' : (hasCache ? 'FALLBACK' : 'FAIL')}] ${cfg.key.padEnd(10)} apps=${apps} v=${ver} ${ok ? '' : reason}`);
  }

  fs.writeFileSync(path.join(ROOT, 'fetch-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n更新 ${report.updated} / 回退 ${report.fallback} / 失败 ${report.failed}`);

  // 全部源都失败 → 硬失败，中止后续流程
  if (report.updated === 0 && report.fallback === 0) {
    console.error('所有上游均不可用且无缓存，中止更新');
    process.exit(2);
  }
})().catch(e => { console.error('拉取流程异常:', e); process.exit(1); });
