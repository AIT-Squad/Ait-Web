/** v3 后仅存的工具：把 prompt 包成 agent 分词器的单个 argv token（引号 + 转义）。
 *
 * plan1 第三版第 2 条取消了主图「新增/修改/删除 chunk」入口（右键收敛为
 * decompose 与 FSD/TDD 规划操作，见 logic/chunkActions.ts）；原 chunk 操作
 * 三选一的命令拼装（chunkCommand/CHUNK_ACTION_LABEL）与预留删除口子
 * （CORE_DELETE_CMD）随入口一并退役——讨论草稿已直写工作区，增改走讨论、
 * 反悔走 discard，不再需要前端拼 create-modify 命令。
 */

/** 把 prompt 包成 agent 分词器的单个 argv token（引号 + 转义），不拼裸文本。 */
export function quoteIntent(prompt: string): string {
  return `"${prompt.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
