// 串联：合并(含熔断) → 写入 dist → 判断是否有实质变化
// merge.js 内部完成熔断，失败会以非 0 退出码中止（由本脚本的调用方处理）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

try {
  // 合并脚本：熔断不通过会 exit 3/4，这里会抛异常
  execFileSync(process.execPath, [path.join(__dirname, 'merge.js')], { cwd: ROOT, stdio: 'inherit' });
} catch (e) {
  console.error('合并/熔断未通过，保留上一版，不发布。退出码:', e.status);
  process.exit(e.status || 1);
}

// 熔断通过 → 写入正式发布文件
if (!fs.existsSync(DIST)) fs.mkdirSync(DIST, { recursive: true });
const merged = fs.readFileSync(path.join(ROOT, 'merged.json5'), 'utf8');
const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'merge-report.json'), 'utf8'));

const gkdFile = path.join(DIST, 'gkd.json5');
const before = fs.existsSync(gkdFile) ? fs.readFileSync(gkdFile, 'utf8') : '';
fs.writeFileSync(gkdFile, merged);
fs.writeFileSync(path.join(DIST, 'gkd.version.json5'), JSON.stringify({
  id: 1111, version: report.version, name: 'L1的GKD订阅',
}, null, 2));

const changed = before !== merged;
console.log('\n=== 发布结果 ===');
console.log('version:', report.version);
console.log('apps:', report.appsOut, '| rules:', report.rulesOut);
console.log('内容变化:', changed ? '是 → 需要提交' : '否 → 无需提交');

// 供 GitHub Actions 读取：是否有实质更新
fs.writeFileSync(path.join(ROOT, 'update-status.json'), JSON.stringify({
  changed, version: report.version, apps: report.appsOut, rules: report.rulesOut,
}, null, 2));
