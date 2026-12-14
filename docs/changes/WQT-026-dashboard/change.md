# WQT-026 · 管理后台运维面板

- 需求来源：2026-12-14 需求方要求集中展示网站可用率、响应时间、服务器资源、备份时间和到期日，确认只允许现有平台 boss 查看，不发布新业务版本。
- 状态：候选已验证，未上线。基线 c49f4b9，与线上 efd2b60 只差发布文档。

## 目标与范围

管理后台 /admin/operations，中文只读，复用平台账号和菜单，不提供部署按钮。只在 accounts 模式开放。菜单、路由及后端都校验 boss。数据来自两地脱敏巡检文件，不读取业务表做统计、不暴露日志、令牌、主机地址或命令。不改变业务权限、数据库结构或依赖。

## 验收标准

- AC-01：匿名拒绝，非 boss、撤权和旧账号模式不可获取，认证后才可读取文件。响应 no-store，错误不泄露路径。缺数据不显示健康。
- AC-02：三个站点对应官网、计分、管理；可切换 1h/24h/7d，按五分钟周期最终一轮计算成功率（全部检查成功）、响应时间 P95（成功周期的最慢检查，最近秩）、采样数和覆盖率。未采样不计为正常或故障。用服务端 UTC 时钟对齐五分钟，窗口含当前周期。缺失/过期突出显示。
- AC-03：两地 CPU、内存、磁盘、备份时间、证书和主机到期；中文时间 UTC+8。移动与桌面可读，手动刷新与自动刷新，不制造假数据。
- AC-04：隔离测试、构建、真实脱敏数据预览，无业务发布。

## 步骤

接口 GET /api/admin/operations?window=24h。窗口只允许 1h、24h、7d，默认 24h。所有时间都是整数 Unix 秒；null 或空数组表示未知。下列为 JSON 字段及类型约定，示例仅说明结构。

输入文件由 WQT-027 配套工具原子写入，默认 /var/lib/wqt-dashboard/summary.json，可设 WQT_OPS_SNAPSHOT。上限 4 MiB，最多 7 天含当期，站点顺序不限，重复时间保留最后采集值。不要将原始对象直接返回。

```json
{"generatedAt":1797236000,"samples":[{"time":1797235803,"brand":{"ok":true,"ms":245},"scoring":{"ok":true,"ms":277},"admin":{"ok":false,"ms":10000}}],"servers":[{"id":"origin","time":1797235803,"cpuPct":30.2,"memoryPct":25,"diskPct":15,"diskFreeMb":40000,"memoryFreeMb":2200,"expiresAt":1799236000,"healthy":true}],"backup":{"at":1797235700,"bytes":722333},"certificateExpiresAt":1799236000}
```

输出字段如下，sites 固定三个 id 为 brand、scoring、admin；servers 固定 origin（香港生产）、probe（杭州探测）。无数据时数值与布尔值使用 null，计数为零，stale 为 true。异常文件可返回 503。每站 1h 12 个、24h 24 个、7d 28 个等宽 buckets，按时间升序。各百分比范围 0–100。stale 站点阈值 11 分钟，服务器和生成时间 6 分钟。

```json
{"now":1797236000,"generatedAt":1797236000,"window":"24h","stale":false,"sites":[{"id":"brand","lastAt":1797235803,"ok":true,"stale":false,"availability":100,"p95Ms":245,"observed":1,"expected":288,"buckets":[{"at":1797235800,"availability":100,"p95Ms":245,"observed":1,"expected":12}]}],"servers":[{"id":"origin","time":1797235803,"stale":false,"cpuPct":30.2,"memoryPct":25,"diskPct":15,"diskFreeMb":40000,"memoryFreeMb":2200,"expiresAt":1799236000,"healthy":true}],"backup":{"at":1797235700,"bytes":722333},"certificateExpiresAt":1799236000}
```

## 验证记录

2026-12-14 在 Node 22.18 运行 node --test tests/runtime/operations*.test.mjs，6 项通过。隔离存储下真实 Express、JWT、账号和角色中间件覆盖匿名、错误签名、降权、解绑、会话撤销、旧模型、缺失文件与字段过滤。验证同周期重试、首尾时段、缺样、未来时间与非法窗口。ESLint、后台构建和制品结构检查通过。Edge 以演练身份读取真实脱敏快照，1440 和 390 宽度无页面横向溢出，验证站点切换、三个时间窗口和手动刷新。未接入生产业务库。

最近状态取最后一个有效周期，历史故障只影响窗口统计。采样不足时另列覆盖率。后台每分钟刷新，支持关闭。到期时间来自巡检配置，续费后需更新配置。候选需配套 WQT-027，主机快照不可置于静态目录。

## 验收与交付

不自动发布候选，真实业务验收另记。
