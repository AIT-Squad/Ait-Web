import { useEffect, useMemo, useRef, useState } from "react";
import { useStore, type ChatMsg } from "../../state/store";
import Splitter from "../../components/Splitter";
import Spinner from "../../components/Spinner";
import SessionHistory from "./SessionHistory";

const CMD_STATE_LBL: Record<string, string> = { running: "执行中…", ok: "ok", err: "失败", confirm: "待确认" };

function draftLines(md: string): number {
  return md.split("\n").length;
}

function CommandCard({ m }: { m: ChatMsg }) {
  const c = m.cmd!;
  return (
    <div className={"cmdcard " + c.state}>
      <div className="ch">
        <span className="cd">$ {c.display}</span>
        <span className="st">{CMD_STATE_LBL[c.state]}</span>
      </div>
      {m.text && <pre>{m.text}</pre>}
    </div>
  );
}

/** plan.md: chat = messages + resizable composer, new/history dialogs.
 * All stage guidance is gone; commands still flow through the same session. */
export default function ChatPanel({ onCollapse }: { onCollapse?: () => void }) {
  const store = useStore();
  const chat = store.chat;
  const [input, setInput] = useState("");
  const [histOpen, setHistOpen] = useState(false);
  const [waited, setWaited] = useState(0);
  const msgsRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const live = chat.mode === "live" && !!chat.sessionId;

  useEffect(() => {
    if (msgsRef.current) msgsRef.current.scrollTop = msgsRef.current.scrollHeight;
  }, [chat.messages, chat.draft, chat.streaming, chat.awaiting]);

  // 已投递但还没有可见产出：显示"思考中"占位并按秒计时（推理阶段没有文本流）
  useEffect(() => {
    if (!chat.awaiting) {
      setWaited(0);
      return;
    }
    const startedAt = Date.now();
    setWaited(0);
    const timer = window.setInterval(() => setWaited(Math.round((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [chat.awaiting]);

  const waitingText = chat.progress ?? (waited >= 20 ? "模型推理中（通常需要 60~90 s）" : "模型思考中");

  // workflow tab / detail tab can push a command into the composer
  useEffect(() => {
    if (store.composerDraft.nonce === 0) return;
    setInput(store.composerDraft.text);
    inputRef.current?.focus();
  }, [store.composerDraft]);

  // slash completion: "/", "/a", "/ait p" … until the first quote / argument
  const slash = useMemo(() => {
    const v = input.trimStart();
    if (!v.startsWith("/") || v.includes('"') || v.includes("\n")) return [];
    const typed = v.replace(/\s+/g, " ");
    if ("/ait ".startsWith(typed)) return store.commands.slice(0, 14);
    // an exact, complete command needs no completion — keeping the popup open
    // would cover the input splitter
    return store.commands
      .filter((c) => `/ait ${c.name}`.startsWith(typed) && `/ait ${c.name}` !== typed)
      .slice(0, 14);
  }, [input, store.commands]);

  // 第九版本：对话框只负责会话与执行回执；业务动作由主图右键 / 操作栏装配命令。
  // 执行中 / 已合并时 composer 禁用（G4/G5）；输入文本一律走 sendChat 单一发送路径。
  const wfState = store.workflow?.state;
  const wfBusy = !!wfState?.busy || store.workflow?.mode === "auto";
  const wfMerged = !!wfState?.merged;
  const composerOff = !live || wfBusy || wfMerged;
  const placeholder = store.workflow?.mode === "auto"
    ? "自动执行中：命令与结果会显示在这里…"
    : wfState?.busy
      ? "执行中…"
      : wfMerged
        ? "版本已合并（仅预览）；可手输 /ait state 查询"
        : "输入补充说明，或手输 /ait … 命令（输入 /ait 查看补全）";
  const composerTip = store.workflow?.mode === "auto"
    ? "自动执行中"
    : wfState?.step === 1 && wfState.sub === "idle"
      ? "Enter 发送 · 右击主图「设计 PRD」可装配命令"
      : "Enter 发送 · Shift+Enter 换行 · 对话不封装业务动作";

  const send = (text = input) => {
    const v = text.trim();
    if (!v || chat.streaming || composerOff) return;
    setInput("");
    void store.sendChat(v);
  };

  return (
    <>
      <div className="ctx c-chat-h">
        <span className="t">对话</span>
        <div className="spacer" />
        <button className="btn sm" data-testid="chat-history-toggle" onClick={() => setHistOpen((o) => !o)} aria-pressed={histOpen}>
        历史对话
        </button>
        <button
        className="btn sm"
        data-testid="chat-new"
        onClick={() => {
          setHistOpen(false);
          void store.newChat();
        }}
        disabled={chat.status === "opening"}
        aria-busy={chat.status === "opening" || undefined}
        >
        新建对话
        {chat.status === "opening" ? <Spinner /> : null}
        </button>
        {onCollapse ? (
          <button className="btn sm" type="button" onClick={onCollapse} title="最小化对话框">
            »
          </button>
        ) : null}
      </div>

      {histOpen ? (
        <SessionHistory onClose={() => setHistOpen(false)} />
      ) : (
        <>
          {chat.mode === "history" && (
            <div className="histbar">
              <span>正在查看历史会话：{chat.title ?? chat.sessionId}</span>
              <button className="btn pri" onClick={() => void store.resumeChat()}>
                继续对话
              </button>
            </div>
          )}

          <div className="msgs" ref={msgsRef} data-testid="chat-messages">
            {chat.messages.map((m, i) =>
              m.role === "cmd" ? (
                <CommandCard m={m} key={i} />
              ) : (
                <div className={"msg " + (m.role === "me" ? "me" : "ai") + (m.wf ? " wf " + m.wf : "")} key={i} data-wf={m.wf ?? undefined}>
                  <div className="av">{m.role === "me" ? "我" : m.wf ? "AIT" : "AI"}</div>
                  <div className="bd">
                    {m.injected && <div className="injected">↳ 附带 {m.injected.replace(/^\[|\]$/g, "")}</div>}
                    <span className="mtext">{m.text}</span>
                    {m.options && m.options.values.length > 0 && (
                      <div className="opts">
                        {m.options.values.map((v) => (
                          <button
                            key={v}
                            className="atbtn"
                            disabled={!live || chat.streaming}
                            onClick={() => {
                              const usage = m.options!.usage;
                              setInput(usage ? usage.replace(/<\[[A-Z]+\]-id>/, v) : v);
                            }}
                          >
                            {v}
                          </button>
                        ))}
                      </div>
                    )}
                    {m.role === "ai" && chat.streaming && i === chat.messages.length - 1 && <span className="cursor">▍</span>}
                  </div>
                </div>
              ),
            )}

            {chat.awaiting && chat.mode === "live" && (
              <div className="msg ai" data-testid="chat-waiting">
                <div className="av">AI</div>
                <div className="bd">
                  <span className="mtext">
                    {waitingText} · 已等待 {waited}s
                  </span>
                  <span className="cursor">▍</span>
                </div>
              </div>
            )}

            {chat.draftMissing && !chat.streaming && chat.mode === "live" && (
              <div className="draftmiss" data-testid="chat-draft-missing">
                <span>
                  本轮没有可写入的草稿 —— 继续回答它的提问，或手输 /ait 命令重试。
                </span>
              </div>
            )}

            {chat.codeWritten && chat.kind === "codegen" && !chat.streaming && chat.mode === "live" && (
              <div className="msg ai" data-testid="chat-code-written">
                <div className="av">AI</div>
                <div className="bd">
                  <b>代码已写入</b> <span className="ln">{chat.codeWritten.targetFile}</span>
                  <div className="injected">
                    {chat.codeWritten.bytes} 字节 · sha256 {chat.codeWritten.sha256.slice(0, 12)}…
                    {chat.codeWritten.receiptOk ? " · 生成回执已登记" : " · 生成回执未登记"}
                  </div>
                </div>
              </div>
            )}

            {chat.draft && !chat.streaming && chat.mode === "live" && (
              <div className="msg ai">
                <div className="av">AI</div>
                <div className="bd">
                  {chat.kind === "codegen" ? (
                    <>
                      <b>代码草稿</b>（{draftLines(chat.draft.markdown)} 行 · target_file {chat.codegen?.targetFile ?? "?"}）— 服务端落盘失败，可复制内容手动写入：
                      <div className="draft">
                        <div className="dh">
                          <span className="t">code draft</span>
                          <span className="ln">{chat.codegen?.targetFile ?? ""}</span>
                        </div>
                        <pre>{chat.draft.markdown}</pre>
                      </div>
                    </>
                  ) : (
                    <>
                      <b>chunk 草稿回执</b>（{draftLines(chat.draft.markdown)} 行）—
                      {chat.draftLanded ? " 已直写版本工作区（未锁定）：" : " 已生成草稿："}
                      <div className="draft" data-testid="chat-draft">
                        <div className="dh">
                          <span className="t">{chat.layer?.toUpperCase()} draft</span>
                          <span className="ln">{chat.draftLanded?.file ?? `versions/${chat.version}/…`}</span>
                        </div>
                        <pre>{chat.draft.markdown}</pre>
                        <div className="df">
                          <span className="c-draft-note">
                            {chat.draftLanded
                              ? `草稿已直写 ${chat.layer?.toUpperCase() ?? ""} 文件：锁定 / 丢弃请在主图操作栏执行，或手输 /ait ${chat.layer ?? "prd"} confirm 等命令`
                              : "草稿等待服务端写入：继续讨论，或手输 /ait 命令"}
                          </span>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          <Splitter kind="input" />

          <div className="composer">
            <div className="c-composer-note">对话 = 会话与执行回执 · /ait 命令请直接输入（斜杠补全只填文本）· 业务动作在主图右键 / 操作栏装配</div>
            <div className="box" style={{ position: "relative" }}>
              {slash.length > 0 && live && (
                <div className="atpop on slashpop" role="listbox" aria-label="/ait 命令">
                  {slash.map((c) => (
                    <button className="ai2" key={c.name} onClick={() => setInput(`/ait ${c.name} `)} title={c.description}>
                      <span className={"kbadge " + (c.needsConfirm ? "test" : c.kind === "discussion" ? "feat" : "root")}>{c.kind}</span>
                      <span className="u">{c.usage}</span>
                    </button>
                  ))}
                </div>
              )}
              <textarea
                id="chat-input"
                data-testid="chat-input"
                ref={inputRef}
                value={input}
                disabled={composerOff}
                placeholder={chat.mode === "history" ? "历史会话只读 —— 点击「继续对话」后可继续" : placeholder}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Tab" && slash.length > 0) {
                    e.preventDefault();
                    setInput(`/ait ${slash[0].name} `);
                  } else if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send();
                  }
                }}
              />
              {chat.streaming ? (
                <button className="btn" onClick={store.stopChat}>
                  停止
                </button>
              ) : (
                <button className="btn pri" data-testid="chat-send" onClick={() => send()} disabled={composerOff}>
                  发送
                </button>
              )}
            </div>
            <div className="c-cfoot">
              <span>{store.readOnly ? "只读版本（仅预览）：写操作已禁用" : "命令与图上操作的执行结果统一回到这里"}</span>
              <span>{composerTip}</span>
            </div>
          </div>
        </>
      )}
    </>
  );
}
