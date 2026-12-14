# WQT-027 发布操作手册

## 谁能发

负责人核对完整提交、制品 SHA256、当前活动摘要、测试和回退目标后留下批准记录。仅已有主机运维员执行，后台、巡检账号和 CI 没有发布入口。参数用于防止错发及过期批准，无法证明审批人身份。不要把待核对输出直接代入批准参数。

## 准备制品

在可信构建机上运行 Python 3.12、Git、Node 22 和 npm。只构建已审查提交，构建会运行提交中的 npm 脚本。应用取指定 Git 提交并按锁文件构建两个前端，额外校验教学视频。官网输入是审核过的独立静态导出目录，提交号由经办人核对，实际文件以 ZIP 摘要为准。禁止直接把正在编辑的目录作为审核依据。

```sh
python3 scripts/ops/release/pack.py app --source "$REPO" --revision "$COMMIT" --tutorial "$VIDEO" --output app.zip
python3 scripts/ops/release/pack.py brand --source "$EXPORT" --revision "$COMMIT" --output brand.zip
```

将所选 ZIP 通过既有受信 SSH 传至主机私有目录。以下按 Linux root 运维会话操作。目标 app 代表计分与管理一体应用，brand 代表官网。先查看活动摘要，校验只会解包到独立目录，写审计，不改流量。

```sh
TOOL=/opt/wqt-release/release.py
python3 "$TOOL" status "$TARGET"
python3 "$TOOL" check "$TARGET" --revision "$COMMIT" --archive "$ZIP" --sha256 "$DIGEST" --expect "$CURRENT"
```

## 单命令切换

核对批准记录上的 APPROVED 与制品摘要完全一致。使用独立 systemd 任务，SSH 断开时仍可完成验证和回退。若命令中断先查状态与日志，勿盲目重试。

```sh
systemd-run --wait --collect --unit="wqt-publish-$TARGET" /usr/bin/python3 "$TOOL" deploy "$TARGET" --revision "$COMMIT" --archive "$ZIP" --sha256 "$DIGEST" --expect "$CURRENT" --approve "$APPROVED"
```

应用先触发一次备份，检查最近成功记录，再切工作目录和版本环境文件并重启服务，可能有短暂中断。官网先校验 Nginx 再重载。验证用本机 HTTPS 入口，检查证书、域名、版本、匿名保护、计分页面和脚本、管理页、卡牌、验证码或官网首页、视频范围响应及表单禁用。外部 DNS 与链路由杭州独立巡检覆盖。单次失败会重试，持续失败则恢复并复验原版本。发生自动回退时命令仍返回失败。可从 journalctl -u wqt-publish-app 和 /var/lib/wqt-release/audit.jsonl 查证。

## 快速回退与断点处理

先重新读取 status。无 pending 时按需确认当前 active.sha256 和 previous.sha256 后执行第一条命令。有 pending 则停止新发布，检查磁盘、配置、服务日志，确认原 active.sha256 后执行第二条。两条命令互斥。

```sh
python3 "$TOOL" rollback "$TARGET" --expect "$CURRENT" --approve "$PREVIOUS"
python3 "$TOOL" recover "$TARGET" --approve "$ORIGINAL"
```

禁止手工删除 pending。进程被强杀、机器掉电或回退验证失败需人工恢复。保留基线、活动、前版和待处理目录，未引用制品经核对后清理。初始 sha256 是文件树摘要，后续 sha256 是 ZIP 摘要，tree 是解包后文件树摘要。全局排他锁防止两个操作者交错切换。

## 首次接管与限制

以 root 将 release.py 安装到 /opt/wqt-release/，权限 0700。只对首次接管且已人工核对的现网执行 init TARGET --revision COMMIT。现有两个目标均已接管。基线依赖目录须保留，后续应用复用该目录。此流程只适合可向后兼容的应用变更。包清单、锁文件、服务入口、主要数据库初始化与迁移文件变更会被拦截。仍需评审运行时写入，程序回退不能撤销已写业务数据、对象存储、外部请求或数据库变化。跨主机迁移和 DNS 切换单独审批。

## 运维摘要

依赖既有 wqt-watch 和 wqt-uptime。两端将 collect.py 安装在 /srv/wqt-next/，目录 /var/lib/wqt-dashboard 为 root 所有、0750，生产端组为 wqtapp，探测端组为 wqtmetrics。用 install-dashboard.sh 安装一分钟定时任务。杭州从 journal 取最近七天，按周期最后一次记录合并，日志轮转或开始监测较晚可能导致不足七天。香港按固定字段重新构造安全摘要，读取失败沿用原时间戳。检查 systemctl status wqt-dashboard.timer 及 journalctl -u wqt-dashboard。证书到期来自本地证书，主机到期来自巡检配置，续期后更新该配置。

香港 /etc/wqt-dashboard/ 仅 root 可读，保存 reader、经带外核对的 known_hosts 和 host。杭州专用无口令登录账号 wqtmetrics 的家目录和授权文件由 root 管理，公钥限定来源地址，使用 restrict 和强制命令 /usr/bin/cat /var/lib/wqt-dashboard/probe.json。禁止配置通用 shell 密钥或端口转发。切换主机前重新核对主机指纹、来源限制和角色。停用时先停止两端 wqt-dashboard.timer，再撤销专用公钥。
