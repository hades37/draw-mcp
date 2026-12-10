# 支付图布局与走线实测

环境为本机 draw.io Desktop 32.8.0。两张图各生成三份可编辑的 `.drawio`，每份文件再由桌面版独立导出 PNG。输入是同一套固定坐标和角色配色，便于区分布局和走线的影响。

## 回环和固定坐标

旧的分层生成器遇到回环时会产生 `NaN`。现在遇环时回退至网格排列，原有节点和回边方向都保留。节点同时提供有效的 `x`、`y` 时视为固定，和自动排版混用时坐标保持不变。自动节点避开已占用的位置，在有明确边界的分组里查找可用空间。回归测试覆盖双节点重试回环、分组内小数坐标、固定在原点的节点和矮分组。

## 支付流程图

样例包含 10 个节点、12 条连线。已支付分支从上方汇合，超时分支在下方形成重试环。右向 ELK 排出了整张图，回边走到主线上方，整图宽度增加约 35%。libavoid 保留原有节点位置，给四条边写入折点，最终 PNG 和基准逐字节一致。这张基准图的走线已经规整，libavoid 的价值主要是把相同的路径记入可编辑文件。

| 版本 | 移动节点 | 新增显式折点的边 | 预览尺寸 | 文件 |
| --- | ---: | ---: | ---: | --- |
| 基准 | — | — | 1976 × 622 | [PNG](artifacts/layouts/payment-flow-baseline.png) · [.drawio](artifacts/layouts/payment-flow-baseline.drawio) |
| ELK | 10/10 | 12/12 | 2661 × 395 | [PNG](artifacts/layouts/payment-flow-elk.png) · [.drawio](artifacts/layouts/payment-flow-elk.drawio) |
| libavoid | 0/10 | 4/12 | 1976 × 622 | [PNG](artifacts/layouts/payment-flow-libavoid.png) · [.drawio](artifacts/layouts/payment-flow-libavoid.drawio) |

## 支付架构图

样例包含 9 个节点、3 个分组和 9 条连线。libavoid 保留了三个分组和所有节点的尺寸、绝对坐标及父子关系。桌面渲染里，“提交扣款”从风控引擎上方绕过，“发布支付事件”从回调接收器上方绕过。绿色事件线与紫色回调线在右侧仍有交叉，并贴近“异步通知”标签。后续应把标签边界纳入布线和检查。[基准 SVG](artifacts/layouts/payment-architecture-baseline.svg) · [libavoid SVG](artifacts/layouts/payment-architecture-libavoid.svg)

右向 ELK 保留了分组归属和连线端点，重新安排了组内顺序、组尺寸和组位置。回调线沿整图顶部绕行，横向空间增加约 50%。有明确分区和版面要求时，固定布局加 libavoid 更适合这张图。

| 版本 | 移动节点及分组 | 新增显式折点的边 | 预览尺寸 | 文件 |
| --- | ---: | ---: | ---: | --- |
| 基准 | — | — | 1615 × 650 | [PNG](artifacts/layouts/payment-architecture-baseline.png) · [.drawio](artifacts/layouts/payment-architecture-baseline.drawio) |
| ELK | 12/12 | 9/9 | 2422 × 502 | [PNG](artifacts/layouts/payment-architecture-elk.png) · [.drawio](artifacts/layouts/payment-architecture-elk.drawio) |
| libavoid | 0/12 | 5/9 | 1615 × 650 | [PNG](artifacts/layouts/payment-architecture-libavoid.png) · [.drawio](artifacts/layouts/payment-architecture-libavoid.drawio) |

## 文档版排版

支付流程采用纵向主线，左侧展开重试和对账，右侧展开已有结果的分支。支付架构采用上下三层，订单与数据库、支付与事件流、回调与外部渠道在相近的列上连线。裁边后测量的宽高比纳入文档版验收，当前样例区间为 1.15–1.90。

| 图表 | 原 libavoid 版宽高比 | 文档版宽高比 | 文件 |
| --- | ---: | --- | --- |
| 支付流程 | 3.41:1 | 1.31:1 | [预览](artifacts/layouts/payment-flow-compact.png) · [.drawio](artifacts/layouts/payment-flow-compact.drawio) · [规格](../examples/payment-flow-compact.json) |
| 支付架构 | 2.64:1 | 1.44:1 | [预览](artifacts/layouts/payment-architecture-compact.png) · [.drawio](artifacts/layouts/payment-architecture-compact.drawio) · [规格](../examples/payment-architecture-compact.json) |

运行 `node tools/compare-payment-layouts.mjs --check-compact`，将文档版交给桌面版无外边距导出，校验实际内容宽高比、节点和边的 ID、分组归属及连线端点。使用 `--render-compact` 可先根据规格重生成文档版，再执行同一组校验。

## MCP 规划、预览和提交

通过 `npm run test:planning` 把两张原始支付图发给 MCP，目标宽高比设为 1.20–1.80。两份原始排版都在首次渲染后超限。MCP 重新排列节点和分组，用 libavoid 布线，保存通过检查的图和无外边距的预览。

| 图表 | 原始宽高比 | 自动重排后 | MCP 产物 |
| --- | ---: | --- | --- |
| 支付流程 | 3.41:1 | 1.41:1（1193 × 844），纵向主线和侧边分支 | [预览](artifacts/planning/payment-flow.png) · [.drawio](artifacts/planning/payment-flow.drawio) |
| 支付架构 | 2.64:1 | 1.41:1（975 × 690），分组改为横带并按依赖排列 | [预览](artifacts/planning/payment-architecture.png) · [.drawio](artifacts/planning/payment-architecture.drawio) |

端到端测试核对了预览图片字节、计划和提交文件的哈希、节点和分组归属、连线端点及标签。draw.io Desktop 打开两份独立文档后，MCP 核对完整文件路径和窗口标识。原桥接窗口的目标、文件、修改状态和图元数保持一致。

七步纵向测试图从 0.24:1 重排至 1.41:1。固定坐标的超宽输入保留约束并返回诊断。已符合比例的固定版流程图首次通过，保持 1.31:1。架构图仍有个别跨分组标签贴近边界，复杂图的全量标签避让留待后续。

## 打开后的局部精修

按完整路径选中第二阶段最终打开的支付架构图。将“下单”“发起支付”“提交扣款”“异步通知”的标签各向上移动 19 个画布单位，移到分组间的留白里。提交后，标签底边到原分界线的实际净距均为 11 个单位。四条连线的端点、折点和渲染路径保持原样，其余 17 个图元的坐标、样式及连接保持一致。

提交前用隔离副本生成预览。提交后从桌面读回实际文档并重新渲染，PNG 与预览逐字节一致。桌面窗口保留了这一批编辑，另存的 `.drawio` 是同一结果的可编辑副本。[修改前](artifacts/refinement/before.png) · [修改后](artifacts/refinement/after.png) · [可编辑副本](artifacts/refinement/payment-architecture-refined.drawio)

`npm run test:local-edit` 在独立副本上用原生编辑器手动调整折点，再通过 MCP 移动标签。一次撤销恢复整批，一次重做重新应用整批。预览后移动节点会使旧计划返回 `DRAWIO_CONFLICT`。即使随后撤销手动移动，旧计划仍会因画布版本变化而失效。冲突和无效批次都不会产生额外改动。

## 预览时自动避让标签

复制精修前保存的原始支付架构图，在桌面版打开。只把窗口 ID 发给 `drawio_preview`，MCP 自行找到了“下单”“发起支付”“提交扣款”“异步通知”四个标签。它们同时碰到分组边界和标题带，共 8 条诊断。自动方案将每个标签上移 18 个画布单位。

预览期间画布保持原样。批量提交到副本后，再从实际桌面窗口读取渲染范围，检查得到 0 条剩余冲突。全部节点、样式、连线端点、折点和实际路径保持原样，实图导出的 PNG 与提交前的预览逐字节一致。[原始渲染](artifacts/label-avoidance/before.png) · [自动避让后](artifacts/label-avoidance/after.png) · [可编辑结果](artifacts/label-avoidance/payment-architecture-labels.drawio)

单元测试另覆盖标签压到其他连线、标签互相重叠、锁定标签以及搜索上限。桌面回归测试在独立副本上验证了手调折点保留与批次撤销，可运行 `npm run test:label-avoidance` 复现。

## 预览时自动绕开贴边连线

从标签避让后的支付架构图打开独立副本，用 `drawio_preview` 选择 `avoid: "edges"`，只把 `pay-channel` 作为改动候选。MCP 依据实际渲染路径发现“提交扣款”在「存储与外部渠道」的上沿 `y=560` 贴行 229.4 个画布单位。

绕行方案在原有两个折点之间插入四个新点，将主横段改到 `y=548`。桌面实测主横段长 205.4 个单位，与原边界相距约 12 个单位。原折点及两端短接段保留。标签通过偏移补偿保持原来的渲染位置，其他 20 个图元以及它们的走线均保持原样。提交后回读实际走线，已无这条连线的长距离贴边诊断，PNG 与预览逐字节一致。[改前](artifacts/edge-avoidance/before.png) · [改后](artifacts/edge-avoidance/after.png) · [可编辑结果](artifacts/edge-avoidance/payment-architecture-edges.drawio)

## 引擎边界与复现

- ELK 适合为没有手工坐标的图生成初稿。本机单节点固定探针中，给节点设 `movable=0` 并传入 `respectFixedPosition: true`，节点仍从 `(450,220)` 移到 `(222,12)`。因此固定位置由本地规划层保护，有固定位置时用 libavoid 走线。
- 本机 CLI 接受 `elkLayered` 和 `orthogonalEdge` 的 JSON 配置。直接传入 `--layout libavoid` 返回未知布局。复现脚本使用可用的 JSON 形式。[draw.io 布局配置说明](https://www.drawio.com/docs/reference/json-layout-specification/)
- 布局对照比较原生文件中按容器换算后的实际坐标，并核对节点、边、父子关系及端点。折点数量衡量写入几何的变化，线是否穿框依据实际渲染判断。详细数据见 [summary.json](artifacts/layouts/summary.json)。

```powershell
npm test
npm run test:export
node tools/compare-payment-layouts.mjs
```
