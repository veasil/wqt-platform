# WQT-019 资料准备证据（2026-12-07）

## 范围与来源

- 使用身份：`lark-cli --profile mktforgood-brand-research --as user`；未输出凭据。
- 来源目录：`https://my.feishu.cn/drive/folder/AAMSfvaaKlIrejd0eRPcmTl0ndc`。
- 递归读取方式：`drive files list`，每个目录 `page_size=200`，按返回的 `has_more` / `next_page_token` 继续。
- 产物目录：`output/download-center/2026-12-07/`（ignored，不入 Git）。
- 来源共 33 项：31 个 Drive 文件下载，在线文档导出 2 项（执行手册 -> PDF，购买清单 -> XLSX）。六类按 `training/live/brand/print/purchase/certificates` 映射。

## 产物统计

- manifest：`output/download-center/2026-12-07/manifest.json`
- 版本化 metadata 清单：`docs/changes/WQT-019-download-catalog/materials.json`；保留来源和校验 metadata，去除本地 `relativePath`。
- 清单条目：33
- 总字节数：567,765,757
- 最大文件：`training/守望者操作指南.mp4`，222,018,270 bytes
- 分类数量：training 3、live 2、brand 14、print 2、purchase 2、certificates 10。
- `manifest.json` 每项包含稳定 `materialKey`、来源 token/URL/type、原始标题、当前文件名、相对路径、大小和 SHA-256。

## 大文件（> 50 MiB）

按要求未转码或修改原素材：

| 相对路径 | 字节数 |
|---|---:|
| `live/桌游离线倒计时_解压后打开index.html.zip` | 126,126,530 |
| `live/2026 桌游规则演示视频.mp4` | 59,700,084 |
| `training/守望者操作指南.mp4` | 222,018,270 |
| `training/计分系统演示和讲解.mp4` | 54,556,702 |

## 格式验证

已执行：

```powershell
Get-Content -Raw output/download-center/2026-12-07/manifest.json | ConvertFrom-Json
Get-FileHash -Algorithm SHA256 <manifest 中每个文件>
pdfinfo 'output/download-center/2026-12-07/training/守望者执行手册 v3.0.pdf'
python -c "from openpyxl import load_workbook; w=load_workbook('<xlsx>', read_only=True, data_only=False); ..."
python -c "import zipfile,xml.etree.ElementTree as ET; ..."  # 只读 XLSX XML
ffprobe -v error -show_entries format=duration:stream=width,height -of json <每个 MP4>
```

结果：11 个 PDF 均可读；手册 PDF 为 4 页且有正文内容。XLSX 只读 XML 检查确认 1 个工作表、11 行、55 个单元格，首行及后续物料行均有非空文本（openpyxl 只读加载也成功）。3 个 MP4 均可由 ffprobe 读取，均为 1920x1080。MP4 时长分别为 160.064s、342.295s、327.146009s。

## 失败与恢复证据

- 首轮批量命令中，`brand/AI5000天品牌Logo_小伍IP横版.png` 返回非零并未产生文件；随后用同一专用 profile、同一来源 token 单项重试成功，最终大小 5,445,167 bytes。
- 首轮批量命令在购买清单导出轮询阶段中断，未将其计为成功；随后串行执行同一来源 sheet 的 `drive +export --file-extension xlsx` 成功，产物大小 8,742 bytes。
- 未发生权限绕过、身份切换、云端写入或部署操作。

## 可重复核验

```powershell
Get-Content -Raw output/download-center/2026-12-07/manifest.json | ConvertFrom-Json
Get-ChildItem -Recurse -File output/download-center/2026-12-07
```

