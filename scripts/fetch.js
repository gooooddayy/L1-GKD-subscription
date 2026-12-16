// 上游拉取 + 校验 + 独立缓存回退 + 失效退役（零依赖，Node 18+）
// 策略：保留优先。软失败（超时/5xx/反爬/内容异常）一律用独立缓存顶着，
//       只有「确凿失效」（所有镜像都 404/410/DNS 消失）或「累计软失败 6 次」才整源剔除。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'sources');     // 活数据：仅校验通过的新数据
const FB_DIR = path.join(ROOT, 'fallback');     // 独立失败缓存：与活数据隔离
const HEALTH_FILE = path.join(ROOT, 'health.json'); // 健康台账
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'sources.json'), 'utf8'));
const SOFT_FAIL_LIMIT = 6; // 兜底：累计软失败 6 次（约半年，每月一次）才剔除

for (const d of [SRC_DIR, FB_DIR]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });

const UA = 'Mozilla/5.0 (compatible; L1-GKD-Updater/1.0)';
const TIMEOUT_MS = 45000;

// 带「是否硬失效」标记的错误
function mkErr(msg, hard) { const e = new Error(msg); e.hard = !!hard; return e; }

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
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'application/json,text/plain,*/*' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    });
  } catch (e) {
    // 网络层：DNS 域名不存在 = 硬失效；超时/连接重置 = 软失败
    const code = (e.cause && e.cause.code) || '';
    const detail = ((e.name || '') + ' ' + (e.message || '') + ' ' + code).slice(0, 150);
    const dnsGone = /ENOTFOUND|ENODATA|EAI_NONAME|ERR_NAME_NOT_RESOLVED/i.test(detail);
    throw mkErr('网络错误: ' + detail, dnsGone);
  }
  // 资源永久删除 = 硬失效（确凿证据）
  if (res.status === 404 || res.status === 410) {
    throw mkErr('HTTP ' + res.status + ' 资源不存在', true);
  }
  // 5xx / 401 / 403 / 429 / 其它 = 软失败（源还在，只是暂时拿不到）
  if (!res.ok) throw mkErr('HTTP ' + res.status, false);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000) throw mkErr('文件过小: ' + buf.length + ' bytes', false);
  if (buf.length > cfg.maxBytes) throw mkErr('文件过大: ' + buf.length + ' bytes', false);
  return buf.toString('utf8');
}

function atomicWrite(file, content) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function retire(h, cfg, kind, reason, srcFile) {
  h.retired = true;
  h.retireKind = kind;           // 'confirmed'（确凿失效）| 'softlimit'（软失败兜底）
  h.reason = reason;
  if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile); // 从活数据移除，整源剔除
  console.log(`[RETIRE:${kind}] ${cfg.key.padEnd(10)} ${reason}`);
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
    sources: [], updated: 0, fallback: 0, retired: 0,
    retiredConfirmed: 0, retiredSoftLimit: 0, failed: 0, retiredKeys: [],
  };

  for (const cfg of CFG) {
    const srcFile = path.join(SRC_DIR, cfg.key + '.json');   // 活数据
    const fbFile = path.join(FB_DIR, cfg.key + '.json');     // 独立缓存
    let h = health[cfg.key] || { fails: 0, retired: false };
    let ok = false, usedUrl = '', reason = '', data = null, apps = 0, ver = null;

    // 已退役的源：不再拉取、不再用旧缓存
    if (h.retired) {
      if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
      report.retired++;
      report[h.retireKind === 'confirmed' ? 'retiredConfirmed' : 'retiredSoftLimit']++;
      report.retiredKeys.push(cfg.key);
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'retired',
        retireKind: h.retireKind, reason: h.reason || '已退役', apps: 0, version: h.lastVersion });
      console.log(`[RETIRED]  ${cfg.key.padEnd(10)} 已退役(${h.retireKind || '?'})，整源剔除`);
      health[cfg.key] = h;
      continue;
    }

    // 逐个镜像尝试：任一成功即停；全失败时判断是否「全部硬失效」
    let allHard = cfg.urls.length > 0; // 所有镜像都是硬失效证据？
    const errs = [];
    for (const url of cfg.urls) {
      try {
        const text = await download(url, cfg);
        const d = parseJson5(text);
        const err = validate(d, cfg);
        if (err) throw mkErr(err, false); // 内容异常 = 软失败
        data = d; apps = d.apps.length; ver = d.version; usedUrl = url; ok = true;
        break;
      } catch (e) {
        if (!e.hard) allHard = false;
        errs.push((e.hard ? '[确证]' : '[临时]') + (e.message || '').slice(0, 150));
        reason = e.message.slice(0, 200);
      }
    }

    if (ok) {
      // 成功：写活数据 + 刷新独立缓存 + 清零软失败计数
      atomicWrite(srcFile, JSON.stringify(data));
      atomicWrite(fbFile, JSON.stringify({ cachedAt: new Date().toISOString(), version: ver, data }));
      h = { fails: 0, retired: false, lastSuccess: new Date().toISOString(),
            lastVersion: ver, lastUrl: usedUrl, reason: '', retireKind: null,
            hardEvidence: '' };
      report.updated++;
      report.sources.push({ key: cfg.key, id: cfg.id, status: 'updated',
        url: usedUrl, reason: '', apps, version: ver, fails: 0 });
    } else {
      // 全镜像失败：软失败计数 +1（无论硬软都先记，硬失效会直接退役）
      h.fails = (h.fails || 0) + 1;
      h.lastFail = new Date().toISOString();
      h.reason = reason;
      h.errors = errs;

      if (allHard) {
        // 确凿失效：所有镜像都返回 404/410/DNS 消失 → 立即清理
        retire(h, cfg, 'confirmed', `确证失效(所有镜像资源不存在/域名消失): ${reason}`, srcFile);
        h.hardEvidence = reason;
        report.retired++;
        report.retiredConfirmed++;
        report.retiredKeys.push(cfg.key);
        report.sources.push({ key: cfg.key, id: cfg.id, status: 'retired',
          retireKind: 'confirmed', reason: h.reason, apps: 0, version: h.lastVersion, fails: h.fails });
      } else if (h.fails >= SOFT_FAIL_LIMIT) {
        // 兜底：软失败累计 6 次（拿不到确凿证据但长期拉不动）→ 清理
        retire(h, cfg, 'softlimit', `连续失败 ${h.fails} 次(兜底阈值${SOFT_FAIL_LIMIT}): ${reason}`, srcFile);
        report.retired++;
        report.retiredSoftLimit++;
        report.retiredKeys.push(cfg.key);
        report.sources.push({ key: cfg.key, id: cfg.id, status: 'retired',
          retireKind: 'softlimit', reason: h.reason, apps: 0, version: h.lastVersion, fails: h.fails });
      } else if (fs.existsSync(fbFile)) {
        // 保留优先：用独立缓存恢复到活数据位置，旧数据继续参与合并
        try {
          const fb = JSON.parse(fs.readFileSync(fbFile, 'utf8'));
          atomicWrite(srcFile, JSON.stringify(fb.data));
          apps = (fb.data.apps || []).length; ver = fb.version;
          report.fallback++;
          h.cacheAge = fb.cachedAt;
          console.log(`[KEEP]    ${cfg.key.padEnd(10)} 临时失败(${h.fails}/${SOFT_FAIL_LIMIT})，保留旧数据(缓存于 ${(fb.cachedAt || '').slice(0, 10)}) apps=${apps}`);
          report.sources.push({ key: cfg.key, id: cfg.id, status: 'fallback',
            reason, apps, version: ver, fails: h.fails, cacheAge: h.cacheAge });
        } catch (e) {
          // 独立缓存也坏了 → 只能剔除（这是数据损坏，不是失效判定）
          if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
          h.retired = true; h.retireKind = 'cachebroken';
          h.reason = '独立缓存损坏: ' + e.message.slice(0, 100);
          report.failed++;
          report.retired++;
          report.retiredKeys.push(cfg.key);
          console.log(`[FAIL]    ${cfg.key.padEnd(10)} 独立缓存损坏，剔除: ${e.message.slice(0, 60)}`);
          report.sources.push({ key: cfg.key, id: cfg.id, status: 'failed',
            reason: h.reason, apps: 0, version: ver, fails: h.fails });
        }
      } else {
        // 无独立缓存 → 剔除（初始就没有基线数据）
        if (fs.existsSync(srcFile)) fs.unlinkSync(srcFile);
        h.retired = true; h.retireKind = 'nocache';
        h.reason = '无独立缓存可用: ' + reason;
        report.failed++;
        report.retired++;
        report.retiredKeys.push(cfg.key);
        console.log(`[FAIL]    ${cfg.key.padEnd(10)} 无缓存可用: ${reason}`);
        report.sources.push({ key: cfg.key, id: cfg.id, status: 'failed',
          reason: h.reason, apps: 0, version: ver, fails: h.fails });
      }
    }

    health[cfg.key] = h;
  }

  atomicWrite(HEALTH_FILE, JSON.stringify(health, null, 2));
  atomicWrite(path.join(ROOT, 'fetch-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n更新 ${report.updated} / 保留旧数据 ${report.fallback} / 确证清理 ${report.retiredConfirmed} / 兜底清理 ${report.retiredSoftLimit} / 异常 ${report.failed}`);
  console.log(`退役源: ${report.retiredKeys.join(', ') || '无'}`);

  // 所有源都退役且没有任何活数据 → 硬失败
  const liveCount = CFG.filter(c => fs.existsSync(path.join(SRC_DIR, c.key + '.json'))).length;
  if (liveCount === 0) {
    console.error('所有上游均不可用，无活数据，中止更新');
    process.exit(2);
  }
})().catch(e => { console.error('拉取流程异常:', e); process.exit(1); });
