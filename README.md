# L1的GKD订阅

整合多个开放 GKD 订阅规则的 Android 去广告订阅，开屏广告跳过优先、热门应用前置、开箱即用。一个链接导入，自动跳过应用开屏广告。

> v1 · 1108 个应用 · 10281 条规则 · 8 个开放订阅整合 · 订阅标识 id `1111`

## 一键导入

复制下面任意一条链接，粘贴到 GKD → 订阅 → `+` → 网络订阅：

```txt
https://cdn.jsdelivr.net/gh/gooooddayy/L1-GKD-subscription@main/dist/gkd.json5
```

```txt
https://raw.githubusercontent.com/gooooddayy/L1-GKD-subscription/main/dist/gkd.json5
```

**两条链接的区别**：第一条是 jsDelivr CDN（国内快，更新后有缓存延迟），第二条是 GitHub 源文件（最权威，国内可能慢）。内容完全一样，任选其一。

> 注意：jsDelivr 有缓存，刚更新后短时间内可能仍是旧内容（规则数还是旧的）。此时改用第二条 GitHub raw 链接即可立刻拿到最新版，或等待缓存自动刷新（几十分钟到几小时）。

导入后在订阅列表开启「L1的GKD订阅」即可。默认启用开屏广告类规则，其它规则按需手动开启。

## 自动更新

本订阅**每月 1 号自动同步上游规则**：GitHub Actions 会拉取 8 个来源、校验、去重合并，通过后自动提升版本号并提交，用户 GKD 里即可检测到更新。同时支持在仓库 Actions 页面手动点 `Run workflow` 随时更新。

更新有多重安全闸门：

- 原则是**保留优先**：上游长期不更新、或只是临时的超时/报错/网络抖动时，一律用**独立缓存**（`fallback/`，与正式数据隔离）顶上，旧规则继续用，不轻易剔除。
- **只有确凿失效才清理**：当某源所有镜像都返回 404/410、域名解析不到（资源确实被删）时，立即整源剔除；若拿不到这种确凿证据但连续失败满 6 次（约半年），才作为兜底剔除。各源健康状态记在 `health.json`。
- 单源规则暴跌超 40%、或合并后整体缩水超 30%，则**中止更新、保留上一版**。
- 版本号仅在规则真正变化时自动 +1，无变化不升版、不提交。所有更新都留有 git 记录，必要时可回滚。

## 如何手动更新

订阅文件放在仓库 `dist/` 目录下。若需手动介入，分两步：

1. **改版本号**：把 `dist/gkd.json5` 和 `dist/gkd.version.json5` 里的 `version` 字段都加 1（当前是 1，改成 2、3…）。**两处必须一致**，否则 GKD 检测不到更新。
2. **覆盖上传**：把新的 `gkd.json5` 和 `gkd.version.json5` 上传到仓库 `dist/` 目录覆盖原文件，commit 到 main 分支。

上传后 GKD 里下拉刷新即可检测更新。jsDelivr 链接有缓存延迟，若没同步可切到 GitHub raw 链接，或等几分钟。

## 使用前须知

- **本项目仅整合互联网上公开发布的 GKD 订阅规则，不编写、不维护任何规则。**
- **本项目每月自动同步上游规则，但无法保证同步一定成功；更新与否、成功与否取决于上游可用性，详见「自动更新」的安全闸门。**
- 使用前请自行判断风险。使用过程中产生的一切后果由使用者自行承担。
- 仅供个人学习交流，**禁止商业化使用**。
- 默认启用开屏广告类规则；开启过多规则可能导致误触、规则阻塞、耗电增加，请按需开启。

## 关于规则来源

本订阅整合自以下开放 GKD 订阅：

| 来源 | 作者 | 维护状态 |
| --- | --- | --- |
| [AdproのGKD订阅](https://github.com/Adpro-Team/GKD_subscription) | Adpro | 已停止维护 |
| [AIsouler的GKD订阅](https://github.com/AIsouler/GKD_subscription) | AIsouler | 已停止维护 |
| [奥怪的GKD订阅](https://github.com/aoguai/subscription) | aoguai | 维护中 |
| [甘霖的GKD订阅](https://github.com/ganlinte/GKD-subscription) | ganlinte | 维护中 |
| [梦念逍遥の订阅](https://github.com/MengNianxiaoyao/gkd-subscription) | 梦念逍遥 | 维护中 |
| [九千院的GKD订阅](https://github.com/jiuqianyuan/GKD_subscription) | jiuqianyuan | 已停止维护 |
| [Mrlc的GKD订阅](https://github.com/mrlctate/gkd-mrlc) | Mrlc | 维护中 |
| [id667的GKD订阅](https://gkd-subscription-667.pages.dev/gkd.json5) | Lin-arm | 维护中 |

整合方式：按应用合并全部规则，行为完全一致的规则去重，保留原作者的禁用状态。规则著作权归各原作者所有。

## 原理（简要）

GKD 是基于无障碍服务的 Android 自动点击工具，用于跳过开屏广告、弹窗广告等。本订阅是一个 JSON5 文件，包含多个应用的规则组：选择器负责定位界面节点，动作负责点击，控制字段负责防误触。整合脚本把 8 个来源的规则按应用归并、去重、排序后生成单文件。想深入了解请看 [GKD 官方文档](https://gkd.li/guide/)。

## 致谢

感谢 [gkd-kit/gkd](https://github.com/gkd-kit/gkd) 及所有规则原作者。本项目仅做整合与去重，规则版权归各自作者所有。
