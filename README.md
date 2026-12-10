# draw.io Desktop MCP 桥接

通过本地 MCP 控制专门启动的 draw.io 桌面窗口，规划布局、预览和精修图表，也可读取画布、截图和导出。原许可见 `LICENSE`，项目基于 [drawio-mcp-bridge](https://github.com/wangcangxing/drawio-mcp-bridge)。

## Windows 一键安装

先安装 draw.io Desktop、Node.js 22 或以上，以及 Codex 桌面应用或 Codex CLI。桥接没有 npm 依赖。[draw.io Desktop 下载](https://github.com/jgraph/drawio-desktop/releases) · [Node.js 下载](https://nodejs.org/) · [Codex CLI 安装](https://learn.chatgpt.com/docs/codex/cli)

在 PowerShell 中执行：

```powershell
git clone https://github.com/hades37/draw-mcp.git
cd draw-mcp
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

脚本检测已安装的程序，验证 MCP 握手、工具清单和 draw.io Desktop 原生 PNG 导出，通过后用 `codex mcp add` 为当前用户注册 `drawio_desktop`。安装验证无需启动受控编辑窗口。[Codex MCP 配置文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

如果使用便携版 draw.io 或安装位置未被检测到，可用 `-DrawioPath` 或环境变量 `DRAWIO_EXE` 指定可执行文件的完整路径。Node.js 和 Codex 也可用 `-NodePath` 和 `-CodexPath` 指定。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DrawioPath "D:\Apps\draw.io\draw.io.exe"
```

默认调试端口是 `9333`，可用 `-Port 9334` 指定其他端口。若已存在同名但配置不同的 MCP，可用 `-Name` 另取名称，或用 `-Replace` 更新该条目。注册使用绝对路径，移动克隆目录后请带 `-Replace` 重跑安装脚本。可在 Codex 的 MCP 设置里移除该条目，或运行 `codex mcp remove drawio_desktop`。

## 验证安装

1. 在仓库目录运行下面的命令，复查注册并重新跑一遍原生 PNG 导出。安装时指定了名称、端口或程序路径，复查时传入相同的参数。

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -VerifyOnly
   ```

2. 可在 Codex 的 MCP 设置里查看 `drawio_desktop`，或运行 `codex mcp get drawio_desktop`。启动命令是 Node.js，参数是克隆目录里的 `src\cli.mjs` 和 `mcp`。
3. 在 Codex 新开聊天，请它调用 `drawio_status`，然后调用 `drawio_launch` 并画一张测试图。在新开的 draw.io 窗口确认图元已经出现在画布上。如果新聊天还没有加载工具，重启 Codex 后再试。

## 开始使用

安装后新开 Codex 聊天加载 `drawio_desktop`，然后可以说：

> 用 drawio_desktop 启动桌面窗口，画一个“用户 → 网关 → 服务 → 数据库”的架构图，保存到当前项目。

首次使用时，AI 应调用 `drawio_launch` 启动独立的受控窗口；之后使用 `drawio_inspect` 和 `drawio_edit` 读取和修改。窗口已启动时先用 `drawio_status` 检查。此桥接不接管普通方式启动的窗口。若受控窗口关闭，重新调用 `drawio_launch`。

如果图已经在受控窗口中，直接描述修改，例如“查看当前图，把数据库改成蓝色，并连接到服务”。可以在窗口内手工编辑；让 AI 使用 `drawio_pull` 指定路径保存一份当前 XML，也可以通过桌面软件正常保存。画布更新本身不自动写回文件。

## 规划并提交新图

在加载了 `drawio_desktop` 的 Codex 会话中，可以说“用支付流程规格做一张宽高比为 1.2–1.8 的图，先给我预览，再保存并在 draw.io 桌面版打开”。

1. `drawio_plan` 接受 `spec` 或本机 `specPath`，并返回 `planId`、每次试排、实测比例和文件哈希。桌面版对图形内容裁边后导出 PNG，以 **1.15–1.90** 作为默认文档比例。可通过 `aspectRatio: { min, max }` 调整。
2. `drawio_preview` 用 `planId` 返回已选计划的原生 PNG。可通过 `output` 写出一份本地 `.png`。
3. `drawio_commit` 用同一个 `planId` 和 `output` 保存可编辑的 `.drawio`，由桌面版打开独立文档并核对文件路径。若目标路径已有不同内容，调用会报错。重试同一份计划和文件时会复用已打开的文档。

默认 `layoutMode: "auto"` 先试原始坐标。比例超限后，针对流程尝试纵向主线或折行，针对分组图尝试分层，并用 libavoid 重新布线。自动模式把坐标当作初始位置。`fixed: true` 保留指定图元的位置，`layoutMode: "fixed"` 用于保留整图坐标。约束使所有候选超限时，规划会报告试排结果，等待调整输入。计划保存在当前 MCP 进程中，最多保留最近 8 份。

已启用实时控制的原窗口可继续使用现有读写工具。新打开的文档可在 draw.io 手工编辑，也可通过下面的局部精修流程指定窗口后修改。

## 精修已打开的图

1. 用 `drawio_documents` 查看受控桌面实例里打开的文件和当前页面。存在同名文档时以完整路径选择窗口，再将它的 `targetId` 传给 `drawio_inspect` 读取图元 ID、连线几何及样式。
2. 用 `drawio_plan` 传入 `targetId` 和 `operations`，然后用返回的 `planId` 预览。预览使用当时的当前页及其未保存内容。
3. 用 `drawio_commit` 传入同一个 `planId`，整批修改会原地应用到该页。在 draw.io 中可以一次撤销。用桌面版正常保存，或用 `drawio_pull` 传入目标窗口 ID 另存副本。

若计划建立后在桌面修改过图形、切换了当前页面，或关掉再打开了文档，提交会返回 `DRAWIO_CONFLICT`。先读回新状态，再生成计划和预览。局部精修支持 `move_edge_label`（页内相对偏移及可选沿线位置）、`move_node`（父容器坐标）、`set_label` 和 `set_style`（只更改传入的样式键）。

自动避让时，直接调用 `drawio_preview { targetId, output? }`。MCP 读取当前页实际显示的连线、分组边界和标签边框，返回冲突清单、建议偏移和原生 PNG。只有发生冲突的连线标签才是移动候选，其他标签和节点也参与避让计算。成功找到移动方案时返回 `planId`，可继续用 `drawio_commit` 提交一次可撤销的批次。找不到合适位置的冲突会留在 `issuesAfter`，没有可提交的移动时 `planId` 为 `null`。

连线避让使用 `drawio_preview { targetId, avoid: "edges", edgeIds?: ["pay-channel"] }`。它检查连线穿过其他节点、长距离贴住分组边界，以及不同连线的长距离重叠。可通过 `edgeIds` 只处理指定连线，同时用整页作为避让环境。绕行只插入折点，保留原有端点、样式和折点顺序。如果绕行会带动该线自己的标签，计划会补偿标签偏移。锁定、无法保留原折点或没有局部安全路线的情况保留在诊断里。

```json
{
  "targetId": "<从 drawio_documents 取得>",
  "operations": [
    { "type": "move_edge_label", "id": "gateway-order", "dy": -19 },
    { "type": "move_edge_label", "id": "gateway-pay", "dy": -19 }
  ]
}
```

## 工具

- `drawio_launch`：启动受控窗口。若配置的调试端口被其他应用占用则报错。
- `drawio_status` / `drawio_inspect`：查看连接状态和当前页面图元，后者返回图元 ID、位置、样式及连线端点。
- `drawio_edit`：以操作数组增量编辑，支持 `add_node`、`add_edge`、`update`、`remove`，每项提供唯一 `id`。同一批编辑作为一次撤销记录；先做基本验证。
- `drawio_pull`：读取完整图表 XML，可另存文件。
- `drawio_apply` / `drawio_open`：整体替换当前画布，需要显式 `overwrite=true`。`drawio_open` 注入文件内容，不改变窗口的当前文件路径。
- `drawio_screenshot`、`drawio_generate`、`drawio_export`：截图、按规格生成、导出 PNG/SVG/PDF。

调用示例：

```json
{"operations":[
  {"type":"add_node","id":"user","label":"用户","x":80,"y":100},
  {"type":"add_node","id":"api","label":"API","x":360,"y":100},
  {"type":"add_edge","id":"user-api","source":"user","target":"api","label":"请求"}
]}
```

## 运行约束

- 桥接通过本机 Electron 调试接口工作，默认地址为 `127.0.0.1:9333`。该端口可让本机其他进程控制受控窗口，请仅在可信的本机环境使用；不要将其对外转发。关闭受控窗口即可关闭其调试接口。
- 受控窗口使用独立配置目录 `%LOCALAPPDATA%\drawio-mcp-bridge`。启动过程会为注入控制钩子刷新新窗口一次；后续的连接和修改不会刷新窗口或自动确认关闭对话框。
- 图表替换会覆盖当前画布状态，应先保存已有内容。简单图元的增量编辑通过图形模型操作；复杂图形、跨页面和 draw.io 新版本的兼容性需要逐项验证。
- 当前实现连接一个受控窗口。修改画布不自动保存。保存操作、批量编辑以及删除都应按用户要求执行。

## 开发验证与手动启动

在本目录执行 `npm test`。已启动受控窗口时，`npm run test:live` 会创建和删除测试图元，并在系统临时目录保存测试文件及截图；请只在专用测试画布中运行。`npm run test:export` 测试桌面版导出。

`npm run test:planning` 用两张初始支付图验证 MCP 重排、PNG 预览和桌面提交。它将可编辑文件和预览保存到 `out/payment-planning` 的新目录，并原生打开两份新文档。

`npm run test:local-edit` 在支付架构图的独立副本上验证局部提交、一次撤销和冲突。也可以在命令后附加 `-- <.drawio 路径>`，使用有相同图元 ID 的支付架构副本作为输入。

`npm run test:label-avoidance` 用同一张架构图验证自动发现标签贴边、生成预览、保留折点及整批撤销。

`npm run test:edge-edit` 在独立桌面实例中验证嵌套分组坐标、插入折点、原折点保留、预览、单次撤销与版本冲突。

也可在 PowerShell 中设置 `$env:DRAWIO_EXE` 为 draw.io 的完整路径，然后运行 `node src/cli.mjs launch` 启动受控窗口，`node src/cli.mjs status` 检查状态。手动启动时可通过 `DRAWIO_CDP_PORT` 调整端口。
