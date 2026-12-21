import type { StoreValue } from "../state/store";
import type { Layer, SpecChunk, SpecFile } from "../types/spec";
import { layerGates } from "./templates";

export interface MenuItem {
  ic?: string;
  label: string;
  /** non-empty = disabled, and this string is the gate reason code */
  why?: string;
  danger?: boolean;
  run?: () => void;
}

export interface MenuGroup {
  label: string;
  items: MenuItem[];
}

function roWhy(store: StoreValue): string | undefined {
  return store.readOnly ? "READ_ONLY_VIEW · 切换到当前开发版本后可操作" : undefined;
}

function writeImpact(layer: Layer, dev: string, rootChunkId: string, parent?: string): string[] {
  const base = [`写入 versions/${dev}/${layer}/${rootChunkId}.md（工作副本，merge 前不触基线）`];
  if (layer === "prd") {
    base.push("PRD 需求 chunk 须含用户故事 + EARS 验收标准（否则 PRD_REQUIREMENT_CONTRACT_VIOLATION 拒落盘）");
    base.push("phase 推进：empty → prd-creating");
  } else if (layer === "fsd") {
    if (parent) base.push(`decomposes 边：${parent} → ${rootChunkId}（子文件 root + splits + :TEST）`);
    base.push("depends_on 申报块建边后从正文剥离（文件 = 依赖边所有权边界）");
  } else {
    if (parent) base.push(`details 边：${parent} → ${rootChunkId}`);
    base.push("target_file 必须唯一（DUPLICATE_TARGET_FILE 拒绝）");
  }
  return base;
}

/** File-level menu — right-click on a node header / side-tree row. */
export function buildFileMenu(store: StoreValue, file: SpecFile): MenuGroup[] {
  const L = file.layer;
  const dev = store.devVersion ?? "";
  const ro = roWhy(store);
  const gates = layerGates(store.phase, !!store.devVersion)[L];
  const groups: MenuGroup[] = [];

  const items: MenuItem[] = [
    {
      ic: "▸",
      label: "发起讨论（两阶段 create）",
      why: ro ?? gates.create ?? undefined,
      run: () =>
        store.startDiscussion({
          layer: L,
          rootChunkId: file.id,
          version: dev,
          action: "add",
        }),
    },
    {
      ic: "✎",
      label: "手填 chunk 落盘（content）",
      why: ro ?? gates.create ?? undefined,
      run: () =>
        store.openModal({
          type: "editor",
          layer: L,
          rootChunkId: file.id,
          version: dev,
          action: "add",
        }),
    },
  ];
  if (L === "tdd") {
    const cgWhy =
      store.phase !== "tdd-confirm" && !!store.devVersion
        ? `TDD_NOT_CONFIRMED · codegen 需 tdd-confirm（当前 ${store.phase}）`
        : null;
    items.push({
      ic: "⌁",
      label: `Codegen prepare → ${file.target ?? ""}`,
      why: ro ?? cgWhy ?? undefined,
      run: () =>
        store.execAction(["codegen", "prepare", file.id, "--version", dev], {
          showResult: true,
          resultTitle: "codegen bundle 指针",
        }),
    });
  }
  groups.push({ label: `${L.toUpperCase()} 文件`, items });

  const working = (store.spec?.files ?? []).filter(
    (f) => f.layer === L && f.chunks.some((c) => c.state === "working"),
  );
  groups.push({
    label: "层操作（confirm/revert 为层级命令）",
    items: [
      {
        ic: "✓",
        label: `Confirm ${L.toUpperCase()} 层（冻结本层）`,
        why: ro ?? gates.confirm ?? undefined,
        run: () =>
          store.execAction([L, "confirm", "--version", dev], {
            title: `确认 ${L.toUpperCase()} 层`,
            desc: `将执行层级命令 confirm —— 作用于整个 ${L.toUpperCase()} 层，不是单个 chunk。`,
            impact: [
              "冻结本层全部 chunk（working → committed）",
              ...working.map((f) => `· ${f.id}（${f.chunks.length} chunk）`),
              `phase → ${L}-confirm`,
            ],
            warn: "层级 confirm 会冻结本层全部 working chunk；下游层的验证前提随之确定。",
          }),
      },
      {
        ic: "↺",
        label: `Revert ${L.toUpperCase()} 层（解锁重做）`,
        danger: true,
        why: ro ?? undefined,
        run: () =>
          store.execAction([L, "revert", "--version", dev], {
            title: `回退 ${L.toUpperCase()} 层`,
            desc: `将执行层级命令 revert —— 解锁整层，phase 退回 ${L}-creating。`,
            impact: ["解锁本层 chunk", "已 confirm 的下游层需相应回退"],
            warn: "revert 会解锁已确认层，可能影响下游层的验证前提。执行前请确认 project-docs 工作区已提交。",
          }),
      },
    ],
  });

  groups.push({
    label: "分析",
    items: [
      { ic: "◎", label: "impact 影响分析（图上高亮）", run: () => store.runImpact(file.id) },
      {
        ic: "⌗",
        label: "查看依赖 deps",
        run: () => store.execAction(["deps", file.id, "--direction", "both"], { showResult: true }),
      },
      { ic: "⌕", label: "搜索引用", run: () => store.execAction(["search", file.id], { showResult: true }) },
    ],
  });
  return groups;
}

/** Split-level menu — right-click on a split row inside a node / outline. */
export function buildSplitMenu(store: StoreValue, file: SpecFile, chunk: SpecChunk): MenuGroup[] {
  const L = file.layer;
  const dev = store.devVersion ?? "";
  const ro = roWhy(store);
  const gates = layerGates(store.phase, !!store.devVersion)[L];
  const groups: MenuGroup[] = [];
  const items: MenuItem[] = [];

  if (chunk.kind === "req") {
    items.push({
      ic: "✎",
      label: "修改需求 chunk（默认 modify 判据）",
      why: ro ?? gates.create ?? undefined,
      run: () =>
        store.openModal({
          type: "editor",
          layer: L,
          rootChunkId: file.id,
          version: dev,
          action: "modify",
        }),
    });
  }
  if (chunk.kind === "feature" && L === "fsd") {
    items.push({
      ic: "✎",
      label: "修改 split（含 depends_on 申报）",
      why: ro ?? gates.create ?? undefined,
      run: () =>
        store.openModal({
          type: "editor",
          layer: L,
          rootChunkId: file.id,
          version: dev,
          action: "modify",
        }),
    });
    items.push({
      ic: "⑃",
      label: "Decompose → 拆出子 FSD 文件",
      why: ro ?? undefined,
      run: () =>
        store.openModal({
          type: "editor",
          layer: L,
          rootChunkId: "",
          version: dev,
          action: "add",
          parent: chunk.id,
        }),
    });
  }
  if (chunk.kind === "test") {
    items.push({
      ic: "⌁",
      label: "details → 新建 TDD",
      why: ro ?? gates.create ?? undefined,
      run: () =>
        store.openModal({
          type: "editor",
          layer: "tdd",
          rootChunkId: "",
          version: dev,
          action: "add",
          parent: chunk.id,
        }),
    });
  }
  if (items.length) groups.push({ label: `split 操作 · ${chunk.id}`, items });

  groups.push({
    label: "分析",
    items: [
      {
        ic: "◎",
        label: "impact 影响分析（图上高亮）",
        run: () => store.runImpact(chunk.id),
      },
      {
        ic: "⌗",
        label: "查看依赖 deps",
        run: () => store.execAction(["deps", chunk.id, "--direction", "both"], { showResult: true }),
      },
    ],
  });
  return groups;
}

export { writeImpact };
