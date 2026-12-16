const fs=require('fs'),path=require('path'),crypto=require('crypto'),vm=require('vm');
const dir=path.resolve(__dirname,'..'); // 仓库根目录

// ===== 配置 =====
const SOURCES=[
 {file:'Adpro_npmmirror.json',   sub:'Adpro',     id:825, base:678,  active:false},
 {file:'AIsouler_github.json',   sub:'AIsouler',  id:666, base:886,  active:false},
 {file:'Aoguai_jsdelivr.json',   sub:'Aoguai',    id:86,  base:72,   active:true},
 {file:'Ganlin_npmmirror.json',  sub:'Ganlin',    id:233, base:610,  active:true},
 {file:'Jiuqian_jsdelivr.json',  sub:'Jiuqian',   id:717, base:776,  active:false},
 {file:'MengNian_npmmirror.json',sub:'MengNian',  id:1,   base:285,  active:true},
 {file:'Mrlc_jsdelivr.json',     sub:'Mrlc',      id:2,   base:693,  active:true},
 {file:'Id667.json',            sub:'Id667',     id:667, base:1024, active:true},
];

// 热门应用排序表（整合后 apps 数组顺序：越靠前越先匹配）
const HOT=[
 'com.tencent.mm','com.tencent.mobileqq','com.ss.android.ugc.aweme','com.eg.android.AlipayGphone',
 'com.taobao.taobao','com.jingdong.app.mall','com.xunmeng.pinduoduo','com.sina.weibo',
 'com.xingin.xhs','tv.danmaku.bili','com.autonavi.minimap','com.baidu.BaiduMap',
 'com.smile.gifmaker','com.netease.cloudmusic','com.tencent.qqmusic','com.sankuai.meituan',
 'me.ele','com.sdu.didi.psnger','ctrip.android.view','com.ss.android.article.news',
 'com.zhihu.android','com.tencent.qqlive','com.qiyi.video','com.youku.phone',
 'com.hunantv.imgo.activity','com.MobileTicket','com.alibaba.android.rimet','cn.wps.moffice_eng',
 'com.tencent.wework','com.google.android.youtube','com.instagram.android','com.twitter.android',
];
const hotRank=id=>{const i=HOT.indexOf(id);return i<0?9999:i;};
const isSplash=g=>/开屏|闪屏|splash|启动广告/i.test((g.name||'')+(g.desc||''));

// ===== 规则规范化签名（用于去重） =====
// 只取"行为相关"字段，忽略 key/snapshotUrls/desc/来源等元信息
function normRule(r){
  if(typeof r==='string') return 'S:'+r; // 字符串简写规则
  const keys=['matches','anyMatches','excludeMatches','excludeAllMatches','action',
    'position','swipeArg','activityIds','excludeActivityIds','versionNames','versionCodes',
    'matchTime','actionMaximum','actionCd','actionDelay','resetMatch','matchRoot',
    'forcedTime','fastQuery','preKeys','actionCdKey','actionMaximumKey','order'];
  const o={};
  for(const k of keys) if(r[k]!==undefined){
    let v=r[k];
    if(Array.isArray(v)) v=v.map(x=>typeof x==='string'?x:(x&&typeof x==='object'?normObj(x):x));
    else if(v&&typeof v==='object') v=normObj(v);
    o[k]=v;
  }
  return 'O:'+JSON.stringify(o);
}
function normObj(o){return JSON.stringify(o,Object.keys(o).sort());}
function ruleSig(r){
  const s=normRule(r);
  return crypto.createHash('md5').update(s).digest('hex');
}
function mergeSnapshots(dst,src){
  const arr=x=>x==null?[]:(Array.isArray(x)?x:[x]);
  const set=new Set([...arr(dst.snapshotUrls),...arr(src.snapshotUrls)]);
  if(set.size) dst.snapshotUrls=[...set];
}

// ===== 统计 =====
const stat={sourcesIn:0,appsIn:0,groupsIn:0,rulesIn:0,
  dupRulesRemoved:0,disabledKept:0,splashRules:0,emptyGroupsRemoved:0};

// appId -> app 聚合容器
const appMap=new Map();

function addGroup(targetApp, g, src){
  const enabled=g.enable!==false;
  const splash=isSplash(g);
  const rs=Array.isArray(g.rules)?g.rules:(g.rules?[g.rules]:[]);
  if(!rs.length){stat.emptyGroupsRemoved++;return;}

  // 归类：用 name 的类别前缀（"-" 前的主类），保证同类跨源归并
  const rawName=g.name||'';
  const cat=g.category!==undefined?('cat:'+g.category):(splash?'开屏广告':(rawName.split(/[-－—]/)[0].trim()||'__noname__'));
  let tg=targetApp.__catMap.get(cat);
  if(!tg){
    tg={};
    for(const k of Object.keys(g)){
      if(['rules','key','snapshotUrls','excludeSnapshotUrls','exampleUrls','enable'].includes(k))continue;
      tg[k]=g[k];
    }
    tg.rules=[];
    tg.__sources=new Set(); tg.__splash=splash||isSplash(tg); tg.__enableStates=new Set(); tg.__seen=new Map(); tg.__keyMap=new Map();
    targetApp.groups.push(tg);
    targetApp.__catMap.set(cat,tg);
  }
  // 合并组级属性：以先到的为准，补齐缺失
  for(const k of Object.keys(g)){
    if(['rules','key','name','desc','snapshotUrls','excludeSnapshotUrls','exampleUrls','enable','category'].includes(k))continue;
    if(tg[k]===undefined) tg[k]=g[k];
  }
  if(!tg.name) tg.name=g.name;
  tg.__sources.add(src.sub);
  tg.__enableStates.add(enabled?'enable':'disable');

  // 规则级去重
  for(const r of rs){
    stat.rulesIn++;
    if(!enabled) stat.disabledKept++;
    if(splash) stat.splashRules++;
    const sig=ruleSig(r);
    if(tg.__seen.has(sig)){stat.dupRulesRemoved++;
      // 即便重复也尝试补快照
      const exist=tg.__seen.get(sig);
      if(typeof r==='object'){
        mergeSnapshots(exist,r);
        // 关键：被删规则的 key 映射到保留规则的 key，修复 preKeys 引用
        if(r.key!==undefined && exist.key!==undefined && r.key!==exist.key){
          tg.__keyMap.set(r.key,exist.key);
        }
      }
      continue;
    }
    let nr;
    if(typeof r==='string') nr=r;
    else {nr={...r}; if(nr.snapshotUrls||nr.excludeSnapshotUrls||nr.exampleUrls){/*保留*/}}
    // 标注来源（不破坏 GKD 字段，用 desc 追加来源信息）
    if(typeof nr==='object' && nr.desc===undefined && src.sub){
      nr.desc='来源:'+src.sub;
    }
    tg.__seen.set(sig,nr);
    tg.rules.push(nr);
  }
}

// ===== 主流程：按源读取，按 appId 聚合 =====
const healthFile=path.join(dir,'health.json');
const health=fs.existsSync(healthFile)?JSON.parse(fs.readFileSync(healthFile,'utf8')):{};
const retiredKeys=Object.keys(health).filter(k=>health[k]&&health[k].retired);
stat.retiredSources=retiredKeys;
for(const s of SOURCES){
  const sf=path.join(dir,'sources',s.sub+'.json');
  if(!fs.existsSync(sf)){stat.skippedSources=(stat.skippedSources||[]).concat(s.sub+'(退役/无数据)');continue;}
  stat.sourcesIn++;
  const d=JSON.parse(fs.readFileSync(sf,'utf8'));
  // 单源熔断：源自身 App 数较基线暴跌 >40% → 中止，不发布
  const nApps=(d.apps||[]).length;
  if(s.base && nApps < s.base*0.6){console.error(`熔断: 源 ${s.sub} App数 ${nApps} < 基线 ${s.base} 的60%`);process.exit(5);}
  for(const a of (d.apps||[])){
    stat.appsIn++;
    if(!appMap.has(a.id)){
      appMap.set(a.id,{
        id:a.id, name:a.name||a.id, groups:[],
        __catMap:new Map(), __sources:new Set(), __splashCount:0,
      });
    }
    const ta=appMap.get(a.id);
    ta.__sources.add(s.sub);
    for(const g of (a.groups||[])) addGroup(ta,g,s);
  }
  // 全局组：挂到特殊 app __global__
  if((d.globalGroups||[]).length){
    if(!appMap.has('__global__')) appMap.set('__global__',{id:'__global__',name:'全局规则',groups:[],__catMap:new Map(),__sources:new Set(),__splashCount:0});
    const ta=appMap.get('__global__');
    for(const g of d.globalGroups){addGroup(ta,g,s);}
  }
}

// ===== 规则组重新编号 + 开屏优先排序 =====
let groupKey=0;
for(const [id,ta] of appMap){
  // 启用状态：同类别跨源有enabled有disabled时，保留 disable（保守，不擅自启用）
  for(const g of ta.groups){
    const hasDisable=g.__enableStates.has('disable');
    if(hasDisable) g.enable=false; // 任一源禁用则禁用（尊重作者意图）
    g.key=groupKey++;
    // 应用 key 重映射：把被删规则 key 替换为保留规则 key，修复 preKeys 断链
    const km=g.__keyMap;
    const resolve=k=>km.has(k)?resolve(km.get(k)):k; // 递归解析链式映射
    // 规则 key 保留原始值（不重编号，避免打断引用），缺失才补
    const usedKeys=new Set();
    let autoKey=0;
    for(const r of g.rules){
      if(typeof r==='object'){
        if(Array.isArray(r.preKeys)) r.preKeys=r.preKeys.map(resolve);
        if(r.actionCdKey!==undefined) r.actionCdKey=resolve(r.actionCdKey);
        if(r.actionMaximumKey!==undefined) r.actionMaximumKey=resolve(r.actionMaximumKey);
        if(r.key===undefined){while(usedKeys.has(autoKey))autoKey++;r.key=autoKey;usedKeys.add(autoKey);autoKey++;}
        else usedKeys.add(r.key);
      }
    }
    // 清理内部字段（保留 __splash 供排序使用）
    delete g.__seen;delete g.__keyMap;delete g.__sources;delete g.__enableStates;
  }
  // 组内排序：开屏广告组置顶
  ta.groups.sort((a,b)=>{
    if(a.__splash!==b.__splash) return a.__splash?-1:1;
    const aDis=a.enable===false,bDis=b.enable===false;
    if(aDis!==bDis) return aDis?1:-1; // 启用的排前
    return 0;
  });
  for(const g of ta.groups)delete g.__splash;
}
// 兜底：剔除解析后仍指向不存在 key 的 preKeys 引用
for(const [id,ta] of appMap){
  for(const g of ta.groups){
    const keys=new Set((Array.isArray(g.rules)?g.rules:[g.rules]).filter(r=>r&&typeof r==='object'&&r.key!==undefined).map(r=>r.key));
    for(const r of g.rules){
      if(r&&typeof r==='object'&&Array.isArray(r.preKeys)){
        const valid=r.preKeys.filter(pk=>keys.has(pk));
        if(valid.length!==r.preKeys.length){stat.brokenPreKeysDropped=(stat.brokenPreKeysDropped||0)+(r.preKeys.length-valid.length);r.preKeys=valid;}
      }
    }
  }
}

// ===== apps 排序：热门在前，其余按规则数降序 =====
const apps=[...appMap.values()].filter(a=>a.id!=='__global__');
const globalApp=appMap.get('__global__');
apps.sort((a,b)=>{
  const hr=hotRank(a.id)-hotRank(b.id);
  if(hr!==0)return hr;
  return b.groups.length-a.groups.length;
});
// 全局组放最前（全局规则优先命中）
const finalApps=[];
if(globalApp){globalApp.groups.sort((x,y)=>x.key-y.key);finalApps.push(globalApp);}
finalApps.push(...apps);

// ===== 统计 =====
stat.appsOut=finalApps.length;
stat.groupsOut=finalApps.reduce((n,a)=>n+a.groups.length,0);
stat.rulesOut=finalApps.reduce((n,a)=>n+a.groups.reduce((m,g)=>m+(Array.isArray(g.rules)?g.rules.length:(g.rules?1:0)),0),0);
stat.hotAppsIncluded=HOT.filter(id=>appMap.has(id)).length;
stat.hotAppsMissing=HOT.filter(id=>!appMap.has(id));

// ===== 熔断：与上一版对比，暴跌则中止，决不覆盖 =====
const prevFile=path.join(dir,'dist','gkd.json5');
let prev=null;
if(fs.existsSync(prevFile)){
  try{
    const txt=fs.readFileSync(prevFile,'utf8').replace(/^\/\/.*\n/,'');
    const s={};vm.createContext(s);prev=vm.runInContext('('+txt+')',s,{timeout:8000});
  }catch(e){console.error('上一版解析失败:',e.message);}
}
const DROP_LIMIT=0.7; // 低于上一版 70% 即熔断
if(prev){
  // 基线要排除已退役源的贡献，否则源正常退役会被误判为暴跌
  const retiredSet=new Set(retiredKeys);
  let pRules=0;
  const pAppsSet=new Set();
  for(const a of (prev.apps||[])){
    let appHasLive=false;
    for(const g of (a.groups||[])){
      const rules=Array.isArray(g.rules)?g.rules:(g.rules?[g.rules]:[]);
      for(const r of rules){
        const from=(typeof r==='object'&&r.desc&&r.desc.indexOf('来源:')===0)?r.desc.slice(3):null;
        if(from&&retiredSet.has(from)) continue; // 退役源规则不计入基线
        pRules++;appHasLive=true;
      }
    }
    if(appHasLive) pAppsSet.add(a.id);
  }
  const pApps=pAppsSet.size;
  stat.prev={apps:pApps,rules:pRules,version:prev.version,excludedRetired:retiredKeys};
  if(stat.appsOut < pApps*DROP_LIMIT){console.error(`熔断: App 数 ${stat.appsOut} < 上版(扣退役)${pApps} 的70%`);process.exit(3);}
  if(stat.rulesOut < pRules*DROP_LIMIT){console.error(`熔断: 规则数 ${stat.rulesOut} < 上版(扣退役)${pRules} 的70%`);process.exit(4);}
}

// ===== 版本号：仅当规则内容真正变化时才 +1，无上限、不重复 =====
// 先构造一份"去掉 version 的内容"用于对比，避免无变化时白白升版
const clean=o=>JSON.parse(JSON.stringify(o,(k,v)=>k.startsWith('__')?undefined:v));
const bodyOf=o=>{const b={...o};delete b.version;return JSON.stringify(b);};

const out={
  id:1111,
  name:'L1的GKD订阅',
  version:0, // 占位，下方按内容变化决定
  author:'L1',
  checkUpdateUrl:'./gkd.version.json5',
  supportUri:'https://github.com/gkd-kit/gkd',
  categories:[
    {key:0,name:'开屏广告'},{key:1,name:'青少年模式'},{key:2,name:'更新提示'},
    {key:3,name:'评价提示'},{key:4,name:'通知提示'},{key:5,name:'权限提示'},
    {key:6,name:'局部广告'},{key:7,name:'全屏广告'},{key:8,name:'分段广告'},
    {key:9,name:'综合广告'},{key:10,name:'功能类'},{key:11,name:'未分类'},
  ],
  globalGroups: globalApp?globalApp.groups:[],
  apps: apps.map(a=>({id:a.id,name:a.name,groups:a.groups})),
};

// 与上一版比较规则主体（忽略 version/name/id 等元信息），相同则不升版
const newBody=bodyOf(clean(out));
const prevBody=prev?bodyOf(clean(prev)):null;
const bodyChanged=prevBody!==null && newBody!==prevBody;
const nextVersion=!prev?1:(bodyChanged?prev.version+1:prev.version);
out.version=nextVersion;

const outClean=clean(out);
stat.version=nextVersion;
stat.bodyChanged=bodyChanged;

// 输出到工作目录（供审阅），正式发布文件由 auto-update.js 写入 dist/
fs.writeFileSync(path.join(dir,'merged.json'),JSON.stringify(outClean));
fs.writeFileSync(path.join(dir,'merged.json5'),'// L1的GKD订阅\n'+JSON.stringify(outClean,null,2));
fs.writeFileSync(path.join(dir,'merge-report.json'),JSON.stringify(stat,null,2));
console.log(JSON.stringify(stat,null,2));
