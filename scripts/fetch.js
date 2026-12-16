// 上游拉取 + 校验 + 独立缓存回退 + 失效退役（零依赖，Node 18+）
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'sources');     // 活数据：仅校验通过的新数据
const FB_DIR = path.join(ROOT, 'fallback');     // 独立失败缓存：与活数据隔离
const HEALTH_FILE = path.join(ROOT, 'health.json'); // 健康台账
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'sources.json'), 'utf8'));
const RETIRE_AFTER = 3; // 连续失败 3 次 → 退役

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
  // 读健康台账（不存在则空）
  let health = {};
  if (fs.existsSync(HEALTH_FILE)) {
    try { health = JSON.parse(fs.readFileSync(HEALTH_FILE, 'utf8')); }
    catch (e) { console.error('健康台账损坏，重建:', e.message); health = {}; }
  }

  const report = {
    time: new Date().toISOString(),
    sources: [], updated: 0, fallback: 0, retired: 0, failed: 0, retiredKeys: [],
  };

  for (const cfg of CFG) {
    const srcFile = path.join(SRC_DIR, cfg.key + '.json');   // 活数据
    const fbFile = path.join(FB_DIR, cfg.key + '.json');     // 独立缓存
    let h = health[cfg.key] || { fails: 0, retired: false };
    let ok = false, usedUrl = '', reason = '', data = null, apps = 0, ver = null;

    // 已退役的源：不再拉取、不再用旧缓存
    if (h.retired) {
      if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile); // 从活数据移除，整源剔除
      report.retired++;
      report.retiredKeys.push(cfg.key);
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'retired',
        reason: h.reason || '已退役', apps: 0, version: h.lastVersion });
      console.log(`[RETIRED] ${cfg.key.padEnd(10)} 已退役，整源剔除`);
      health[cfg.key] = h;
      continue;
    }

    for (const url of cfg.urls) {
      try {
        const text = await download(url, cfg);
        const d = parseJson5(text);
        const err = validate(d, cfg);
        if (err) throw new Error(err);
        data = d; apps = d.apps.length; ver = d.version; usedUrl = url; ok = true;
        break;
      } catch (e) { reason = e.message.slice(0, 200); }
    }

    if (ok) {
      // 成功：写活数据 + 刷新独立缓存 + 清零失败计数
      atomicWrite(srcFile, JSON.stringify(data));
      atomicWrite(fbFile, JSON.stringify({ cachedAt: new Date().toISOString(), version: ver, data }));
      h = { fails: 0, retired: false, lastSuccess: new Date().toISOString(),
            lastVersion: ver, lastUrl: usedUrl, reason: '' };
      report.updated++;
    } else {
      // 失败：连续计数 +1
      h.fails = (h.fails || 0) + 1;
      h.lastFail = new Date().toISOString();
      h.lastVersion = h.lastVersion || null;
      h.reason = reason;

      if (h.fails >= RETIRE_AFTER) {
        // 达到退役阈值：删除活数据（整源剔除），不用旧缓存
        h.retired = true;
        h.reason = `连续失败 ${h.fails} 次，已退役: ${reason}`;
        if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
        report.retired++;
        report.retiredKeys.push(cfg.key);
        console.log(`[RETIRE]  ${cfg.key.padEnd(10)} 连续失败 ${h.fails} 次 → 退役剔除`);
      } else if (fs.existsSync(fbFile)) {
        // 未达阈值：用独立缓存恢复到活数据位置
        try {
          const fb = JSON.parse(fs.readFileSync(fbFile, 'utf8'));
          atomicWrite(srcFile, JSON.stringify(fb.data));
          apps = (fb.data.apps || []).length; ver = fb.version;
          report.fallback++;
          h.cacheAge = fb.cachedAt;
          console.log(`[FALLBACK] ${cfg.key.padEnd(10)} 第${h.fails}次失败，用独立缓存(缓存于 ${(fb.cachedAt||'').slice(0,10)}) apps=${apps}`);
        } catch (e) {
          // 独立缓存也坏了 → 删除活数据，计入失败
          if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
          report.failed++;
          console.log(`[FAIL]    ${cfg.key.padEnd(10)} 独立缓存损坏，剔除: ${e.message.slice(0,60)}`);
        }
      } else {
        // 无独立缓存 → 删除活数据（若有），计入失败
        if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
        report.failed++;
        console.log(`[FAIL]    ${cfg.key.padEnd(10)} 无缓存可用: ${reason}`);
      }
    }

    health[cfg.key] = h;
    if (!h.retired && !ok && h.fails < RETIRE_AFTER) {
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'fallback',
        reason, apps, version: ver, fails: h.fails, cacheAge: h.cacheAge });
    } else if (ok) {
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'updated',
        url: usedUrl, reason: '', apps, version: ver, fails: 0 });
    } else if (h.retired) {
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'retired',
        reason: h.reason, apps: 0, version: h.lastVersion, fails: h.fails });
    } else {
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'failed',
        reason, apps: 0, version: ver, fails: h.fails });
    }
  }

  atomicWrite(HEALTH_FILE, JSON.stringify(health, null, 2));
  atomicWrite(path.join(ROOT, 'fetch-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n更新 ${report.updated} / 回退 ${report.fallback} / 退役 ${report.retired} / 失败 ${report.failed}`);
  console.log(`退役源: ${report.retiredKeys.join(', ') || '无'}`);

  // 所有源都退役/失败且没有任何活数据 → 硬失败
  const liveCount = CFG.filter(c => fs.existsSync(path.join(SRC_DIR, c.key + '.json'))).length;
  if (liveCount === 0) {
    console.error('所有上游均不可用，无活数据，中止更新');
    process.exit(2);
  }
})().catch(e => { console.error('拉取流程异常:', e); process.exit(1); });
