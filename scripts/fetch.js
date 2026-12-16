// 上游拉取 + 校验 + 独立缓存回退（零依赖，Node 18+）
// 策略：永不清理。任何源任何失败都不剔除，一律用最后一次成功抓取的数据继续参与合并。
//       失败只累加计数、记录原因到 health.json 供人工查看，不自动删除任何源。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'sources');     // 活数据：最后一次成功抓取的数据
const FB_DIR = path.join(ROOT, 'fallback');     // 独立缓存：每次成功同步刷新
const HEALTH_FILE = path.join(ROOT, 'health.json'); // 健康台账：只记录，不触发清理
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'sources.json'), 'utf8'));

for (const d of [SRC_DIR, FB_DIR]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

const UA = 'Mozilla/5.0 (compatible; L1-GKD-Updater/1.0)';
const TIMEOUT_MS = 45000;

function parseJson5(text) {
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

function atomicWrite(file, content) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

(async () => {
  let health = {};
  if (fs.existsSync(HEALTH_FILE)) {
    try { health = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8')); }
    catch (e) { console.error('健康台账损坏，重建:', e.message); health = {}; }
  }

  const report = {
    time: new Date().toISOString(),
    sources: [], updated: 0, keptLast: 0, noBaseline: 0,
  };

  for (const cfg of CFG) {
    const srcFile = path.join(SRC_DIR, cfg.key + '.json');   // 活数据（用最后成功数据）
    const fbFile = path.join(FB_DIR, cfg.key + '.json');     // 独立缓存
    let h = health[cfg.key] || { fails: 0 };
    let ok = false, usedUrl = '', reason = '', data = null, apps = 0, ver = null;

    // 逐个镜像尝试：任一成功即停
    const errs = [];
    for (const url of cfg.urls) {
      try {
        const text = await download(url, cfg);
        const d = parseJson5(text);
        const err = validate(d, cfg);
        if (err) throw new Error(err);
        data = d; apps = d.apps.length; ver = d.version; usedUrl = url; ok = true;
        break;
      } catch (e) {
        errs.push((e.message || '').slice(0, 150));
        reason = e.message.slice(0, 200);
      }
    }

    if (ok) {
      // 成功：刷新活数据 + 独立缓存 + 清零失败计数
      atomicWrite(srcFile, JSON.stringify(data));
      atomicWrite(fbFile, JSON.stringify({ cachedAt: new Date().toISOString(), version: ver, data }));
      h = { fails: 0, lastSuccess: new Date().toISOString(), lastVersion: ver,
            lastUrl: usedUrl, reason: '' };
      report.updated++;
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'updated',
        url: usedUrl, reason: '', apps, version: ver, fails: 0 });
      console.log(`[OK]      ${cfg.key.padEnd(10)} 更新成功 apps=${apps} v=${ver}`);
    } else {
      // 失败：永不清理。用最后一次成功的数据继续，只累加计数供查看
      h.fails = (h.fails || 0) + 1;
      h.lastFail = new Date().toISOString();
      h.reason = reason;
      h.errors = errs;

      if (fs.existsSync(fbFile)) {
        // 有独立缓存 → 恢复到活数据（缓存是最后成功的那份）
        try {
          const fb = JSON.parse(fs.readFileSync(fbFile, 'utf8'));
          atomicWrite(srcFile, JSON.stringify(fb.data));
          apps = (fb.data.apps || []).length; ver = fb.version;
          h.cacheAge = fb.cachedAt;
          report.keptLast++;
          console.log(`[KEEP]    ${cfg.key.padEnd(10)} 拉取失败(累计${h.fails}次)，沿用最后数据(缓存于 ${(fb.cachedAt || '').slice(0, 10)}) apps=${apps}`);
          report.sources.push({ key: cfg.key, id: cfg.id, status: 'keptLast',
            reason, apps, version: ver, fails: h.fails, cacheAge: fb.cachedAt });
        } catch (e) {
          // 缓存损坏但活数据可能还在 → 保留活数据不动，不删
          report.noBaseline++;
          console.log(`[WARN]    ${cfg.key.padEnd(10)} 独立缓存损坏，保留现有活数据: ${e.message.slice(0, 60)}`);
          report.sources.push({ key: cfg.key, id: cfg.id, status: 'cacheBroken',
            reason: e.message.slice(0, 150), fails: h.fails });
        }
      } else if (fs.existsSync(srcFile)) {
        // 无独立缓存但活数据在 → 保留活数据，不删
        try {
          const cur = JSON.parse(fs.readFileSync(srcFile, 'utf8'));
          apps = (cur.apps || []).length; ver = cur.version;
        } catch (e) { /* 活数据也坏，记 0 */ }
        report.keptLast++;
        console.log(`[KEEP]    ${cfg.key.padEnd(10)} 拉取失败(累计${h.fails}次)，沿用现有活数据 apps=${apps}`);
        report.sources.push({ key: cfg.key, id: cfg.id, status: 'keptLast',
          reason, apps, version: ver, fails: h.fails });
      } else {
        // 从来没成功过、也没有活数据 → 无法提供规则，跳过（不创建空文件、不删除）
        report.noBaseline++;
        console.log(`[SKIP]    ${cfg.key.padEnd(10)} 无历史数据可用: ${reason.slice(0, 60)}`);
        report.sources.push({ key: cfg.key, id: cfg.id, status: 'noBaseline',
          reason, fails: h.fails });
      }
    }

    health[cfg.key] = h;
  }

  atomicWrite(HEALTH_FILE, JSON.stringify(health, null, 2));
  atomicWrite(path.join(ROOT, 'fetch-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n更新 ${report.updated} / 沿用最后数据 ${report.keptLast} / 无基线 ${report.noBaseline}`);

  // 所有源都没有活数据 → 硬失败（订阅会是空的，必须中止）
  const liveCount = CFG.filter(c => fs.existsSync(path.join(SRC_DIR, c.key + '.json'))).length;
  if (liveCount === 0) {
    console.error('所有上游均无活数据，中止更新');
    process.exit(2);
  }
})().catch(e => { console.error('拉取流程异常:', e); process.exit(1); });
