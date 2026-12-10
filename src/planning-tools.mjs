import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const planId = { type: 'string', description: '同一个 MCP 会话中 drawio_plan 返回的 planId' };
const output = (extension) => ({
  type: 'string',
  description: `本机输出路径，扩展名为 ${extension}。同名的不同内容文件不会被覆盖。`,
});

const cellId = { type: 'string', description: 'drawio_inspect 返回的图元 ID' };
const targetId = { type: 'string', description: 'drawio_documents 返回的目标窗口 ID' };
function operation(type, properties, required = []) {
  return {
    type: 'object',
    properties: { type: { type: 'string', const: type }, id: cellId, ...properties },
    required: ['type', 'id', ...required],
    additionalProperties: false,
  };
}

export const PLANNING_TOOLS = [
  {
    name: 'drawio_documents',
    description: '列出本机受控 draw.io 中已打开的文档、绝对文件路径、当前页面和目标窗口 ID。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'drawio_plan',
    description: '用 spec/specPath 规划新图，或用 targetId 与 operations 规划已打开文档的局部精修。计划生成原生预览，局部精修只修改指定图元。',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'object', description: '包含 nodes、edges、groups 的绘图规格，与 specPath 二选一。' },
        specPath: { type: 'string', description: '本机 JSON 规格文件路径，与 spec 二选一。' },
        targetId,
        operations: {
          type: 'array',
          description: '局部精修操作，提交时作为一次撤销记录。与 targetId 一起使用。',
          minItems: 1,
          maxItems: 100,
          items: {
            oneOf: [
              operation('move_edge_label', {
                dx: { type: 'number', description: '相对当前标签向右移动的页内单位，负值向左。' },
                dy: { type: 'number', description: '相对当前标签向下移动的页内单位，负值向上。' },
                position: { type: 'number', minimum: -1, maximum: 1, description: '沿连线位置，-1 为起点，1 为终点。' },
              }),
              operation('move_node', { x: { type: 'number' }, y: { type: 'number' } }),
              operation('insert_edge_waypoints', {
                insertions: {
                  type: 'array',
                  minItems: 1,
                  description: '按原有折点的索引插入新点。x/y 是连线父容器坐标。',
                  items: {
                    type: 'object',
                    properties: {
                      index: { type: 'integer', minimum: 0 },
                      points: {
                        type: 'array', minItems: 1,
                        items: {
                          type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } },
                          required: ['x', 'y'], additionalProperties: false,
                        },
                      },
                    },
                    required: ['index', 'points'], additionalProperties: false,
                  },
                },
              }, ['insertions']),
              operation('set_label', { label: { type: 'string' } }, ['label']),
              operation('set_style', {
                style: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
              }, ['style']),
            ],
          },
        },
        aspectRatio: {
          type: 'object',
          description: '内容宽高比区间，默认 1.15–1.90。比例按无边距的桌面预览测量。',
          properties: { min: { type: 'number', exclusiveMinimum: 0 }, max: { type: 'number', exclusiveMinimum: 0 } },
          required: ['min', 'max'],
          additionalProperties: false,
        },
        layoutMode: {
          type: 'string',
          enum: ['auto', 'fixed'],
          description: 'auto 以坐标作为起始排版，超限时可移动未锁定图元。fixed 保留指定坐标。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_preview',
    description: '传入 planId 预览已有计划。传入 targetId 则自动检查标签，或用 avoid=edges 检查连线并生成可预览的局部绕行方案。',
    inputSchema: {
      type: 'object',
      properties: {
        planId, targetId,
        avoid: { type: 'string', enum: ['labels', 'edges'], description: '传入 targetId 时选择避让类型，默认 labels。' },
        edgeIds: {
          type: 'array', minItems: 1, uniqueItems: true, items: cellId,
          description: '在 avoid=edges 模式下只为这些连线规划绕行，其余连线仍参与碰撞检查。',
        },
        output: output('.png'),
      },
      additionalProperties: false,
    },
  },
  {
    name: 'drawio_commit',
    description: '提交新图时要求 output 并打开独立文档。提交局部精修时只需 planId，会原地应用一个可撤销批次。目标页有改动时报告冲突。',
    inputSchema: {
      type: 'object',
      properties: { planId, output: output('.drawio') },
      required: ['planId'],
      additionalProperties: false,
    },
  },
];

const recentPlans = new Map();
const maxPlans = 8;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function describe(plan) {
  if (plan.kind === 'local') {
    return {
      planId: plan.id,
      mode: 'local',
      ...plan.snapshot,
      baseRevision: plan.baseRevision,
      changes: plan.changes,
      width: plan.width,
      height: plan.height,
      aspectRatio: plan.aspectRatio,
      previewSha256: plan.previewSha256,
      ...plan.avoidance,
    };
  }
  return {
    planId: plan.id,
    width: plan.width,
    height: plan.height,
    aspectRatio: plan.aspectRatio,
    layout: plan.layout,
    attempts: plan.attempts,
    sha256: plan.sha256,
    previewSha256: plan.previewSha256,
  };
}

function remember(plan) {
  const stored = { ...plan, id: randomUUID(), previewSha256: hash(plan.png) };
  recentPlans.set(stored.id, stored);
  if (recentPlans.size > maxPlans) recentPlans.delete(recentPlans.keys().next().value);
  return stored;
}

async function planRefinement(args) {
  if (args.spec !== undefined || args.specPath !== undefined || args.aspectRatio !== undefined || args.layoutMode !== undefined) {
    throw new Error('局部精修使用 targetId 和 operations。spec、specPath 及重新排版选项仅适用于新图');
  }
  if (typeof args.targetId !== 'string' || !args.targetId.trim()) throw new Error('局部精修需要 targetId');
  if (!Array.isArray(args.operations) || !args.operations.length || args.operations.length > 100) {
    throw new Error('operations 必须包含 1–100 个操作');
  }
  return buildRefinement({ targetId: args.targetId, operations: structuredClone(args.operations) });
}

async function buildRefinement({ targetId, operations, expectedBaseline, avoidance }) {
  const { planLocalChanges } = await import('./local-editor.mjs');
  const { renderLocalPreview } = await import('./local-preview.mjs');
  const { baseline, snapshot, changes, xml } = await planLocalChanges({ targetId, operations, expectedBaseline });
  const rendered = await renderLocalPreview(xml);
  return remember({
    kind: 'local',
    baseline,
    baseRevision: hash(JSON.stringify(baseline)),
    snapshot,
    changes,
    operations,
    avoidance,
    ...rendered,
  });
}

async function previewAvoidance({ targetId, output, avoid = 'labels', edgeIds }) {
  if (typeof targetId !== 'string' || !targetId.trim()) throw new Error('自动避让需要 targetId');
  if (avoid !== 'labels' && avoid !== 'edges') throw new Error('avoid 必须是 labels 或 edges');
  if (edgeIds !== undefined && (avoid !== 'edges' || !Array.isArray(edgeIds) || !edgeIds.length ||
      new Set(edgeIds).size !== edgeIds.length || edgeIds.some(id => typeof id !== 'string' || !id))) {
    throw new Error('edgeIds 仅用于 edges 模式，必须是非空、无重复的连线 ID 数组');
  }
  const { captureLabelScene } = await import('./local-editor.mjs');
  const scene = await captureLabelScene({ targetId });
  if (edgeIds) {
    const knownEdges = new Set(scene.cells.filter(cell => cell.kind === 'edge').map(cell => cell.id));
    const unknown = edgeIds.filter(id => !knownEdges.has(id));
    if (unknown.length) throw new Error('当前页没有这些连线：' + unknown.join('、'));
  }
  const calculated = avoid === 'edges'
    ? (await import('./edge-avoidance.mjs')).suggestEdgeAvoidance(scene.cells, { edgeIds })
    : (await import('./label-avoidance.mjs')).suggestLabelAvoidance(scene.cells);
  const diagnostics = { avoid, ...calculated };

  let info, png;
  if (diagnostics.operations.length) {
    const plan = await buildRefinement({
      targetId,
      operations: [...diagnostics.operations, ...(diagnostics.labelCompensations ?? [])],
      expectedBaseline: scene.baseline,
      avoidance: diagnostics,
    });
    info = describe(plan);
    png = plan.png;
  } else {
    const { renderLocalPreview } = await import('./local-preview.mjs');
    const rendered = await renderLocalPreview(scene.xml);
    png = rendered.png;
    info = {
      planId: null,
      mode: 'local',
      ...scene.snapshot,
      ...diagnostics,
      changes: [],
      width: rendered.width,
      height: rendered.height,
      aspectRatio: rendered.aspectRatio,
      previewSha256: hash(png),
    };
  }

  if (output !== undefined) info.output = await saveArtifact(output, '.png', png);
  return toolResult(info, png);
}

function toolResult(info, png) {
  const content = [{ type: 'text', text: JSON.stringify(info, null, 2) }];
  if (png) content.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
  return { content, structuredContent: info, isError: false };
}

async function getSpec(args) {
  if ((args.spec === undefined) === (args.specPath === undefined)) {
    throw new Error('请提供 spec 或 specPath，二者只能选一个');
  }
  const spec = args.specPath === undefined ? args.spec :
    JSON.parse(await fs.readFile(path.resolve(args.specPath), 'utf8'));
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('spec 必须是 JSON 对象');
  return spec;
}

async function saveArtifact(outputPath, extension, bytes) {
  if (typeof outputPath !== 'string' || path.extname(outputPath).toLowerCase() !== extension) {
    throw new Error(`output 必须是 ${extension} 文件路径`);
  }
  const target = path.resolve(outputPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  let file;
  try {
    file = await fs.open(target, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size !== bytes.length || !(await fs.readFile(target)).equals(bytes)) {
      throw new Error(`输出文件已存在且内容不同，请换一个路径：${target}`);
    }
    return target;
  }
  try {
    await file.writeFile(bytes);
    await file.close();
  } catch (error) {
    await file.close().catch(() => {});
    await fs.unlink(target).catch(() => {});
    throw error;
  }
  return target;
}

export async function callPlanningTool(name, args) {
  if (name === 'drawio_documents') {
    const { listLocalDocuments } = await import('./local-editor.mjs');
    return toolResult({ documents: await listLocalDocuments() });
  }
  if (name === 'drawio_plan') {
    if (args.targetId !== undefined || args.operations !== undefined) {
      return toolResult(describe(await planRefinement(args)));
    }
    const spec = await getSpec(args);
    const { buildDiagramPlan } = await import('./planner.mjs');
    const result = await buildDiagramPlan({ spec, aspectRatio: args.aspectRatio, layoutMode: args.layoutMode });
    const plan = remember({
      ...result,
      xml: Buffer.from(result.xml, 'utf8'),
      sha256: hash(result.xml),
    });
    return toolResult(describe(plan));
  }

  if (name === 'drawio_preview') {
    if (args.targetId !== undefined) {
      if (args.planId !== undefined) throw new Error('planId 和 targetId 二者只能选一个');
      return previewAvoidance(args);
    }
    if (args.avoid !== undefined || args.edgeIds !== undefined) throw new Error('avoid 和 edgeIds 需要通过 targetId 指定当前画布');
  }

  const plan = recentPlans.get(args.planId);
  if (!plan) throw new Error('这个计划在当前会话中不可用，请重新调用 drawio_plan');
  if (name === 'drawio_preview') {
    const info = describe(plan);
    if (args.output !== undefined) info.output = await saveArtifact(args.output, '.png', plan.png);
    return toolResult(info, plan.png);
  }

  if (plan.kind === 'local') {
    if (args.output !== undefined) throw new Error('局部精修提交到已打开的窗口，请省略 output');
    const { commitLocalChanges } = await import('./local-editor.mjs');
    const result = await commitLocalChanges({ baseline: plan.baseline, operations: plan.operations });
    return toolResult({ ...describe(plan), ...result });
  }

  const { openPlannedDocument } = await import('./open-planned.mjs');
  const output = await saveArtifact(args.output, '.drawio', plan.xml);
  try {
    const desktop = await openPlannedDocument({ file: output });
    if (desktop.opened !== true) throw new Error('桌面版没有确认打开文件');
    return toolResult({ ...describe(plan), output, opened: true, desktop });
  } catch (error) {
    throw new Error(`计划已保存到 ${output}，打开桌面文档失败：${error.message}`);
  }
}
