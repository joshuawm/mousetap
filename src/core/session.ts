import type { LanguageDefinition } from "./registry.ts";

type DebugEvent = { event: string; reqId?: number; message?: string };
type Emit = (event: DebugEvent) => void;
type Message = {
  sessionId: string; runId: string; pauseId: number; requestId: number;
  cmd: string; payload: { language: string; reqId?: number };
};
type Adapter = {
  init(): Promise<void>;
  send(command: object): Promise<void>;
  dispose(): Promise<void>;
  onEvent: Emit;
};
type Run = {
  spec: LanguageDefinition;
  start: Message;
  pauseId: number;
  state: "preparing" | "running" | "paused" | "idle";
  adapter?: Adapter;
  timer?: ReturnType<typeof setTimeout>;
  evaluations: Message[];
  expansions: Map<number, Message>;
};

export class SessionManager {
  private runs = new Map<string, Run>();
  private create: (spec: LanguageDefinition, emit: Emit) => Promise<Adapter>;
  private post: (message: object) => void;
  private limit: number;

  constructor(create: SessionManager["create"], post: SessionManager["post"], limit = Infinity) {
    this.create = create;
    this.post = post;
    this.limit = limit;
  }

  private reply(message: Message, event: DebugEvent, pauseId = message.pauseId) {
    const { sessionId, runId, requestId } = message;
    this.post({ type: "EVENT", sessionId, runId, requestId, pauseId, event });
  }

  private receive(run: Run, event: DebugEvent) {
    const { sessionId } = run.start;
    if (this.runs.get(sessionId) !== run || run.state === "idle") return;
    if (event.event === "evalResult" || event.event === "expandResult") {
      const request = event.event === "evalResult" ? run.evaluations.shift() : run.expansions.get(event.reqId!);
      if (event.reqId != null) run.expansions.delete(event.reqId);
      if (request && request.pauseId === run.pauseId && run.state === "paused") this.reply(request, event);
      return;
    }
    if (event.event === "stopped") {
      run.pauseId++;
      run.state = "paused";
    }
    this.reply(run.start, event, run.pauseId);
    if (event.event === "exited" && run.spec.capabilities.reuseAfterExit) {
      run.state = "idle";
      run.timer = setTimeout(() => void this.release(sessionId), 60_000);
    } else if (event.event === "exited" || event.event === "error") {
      void this.release(sessionId);
    }
  }

  async release(sessionId: string) {
    const run = this.runs.get(sessionId);
    if (!run) return;
    this.runs.delete(sessionId);
    clearTimeout(run.timer);
    await run.adapter?.dispose().catch(() => {});
  }

  async close() {
    await Promise.all([...this.runs.keys()].map(id => this.release(id)));
  }

  async handle(message: Message, spec?: LanguageDefinition) {
    const { sessionId, cmd, payload, runId } = message;
    let run = this.runs.get(sessionId);
    if (cmd !== "start" && (!run || run.start.runId !== runId)) return;
    if (cmd === "quit") {
      await this.release(sessionId);
      this.reply(message, { event: "cancelled" });
      return;
    }
    try {
      if (cmd === "start") {
        if (!spec) throw new Error("Unknown language");
        if (!run && this.runs.size >= this.limit) {
          const idle = [...this.runs.values()].find(item => item.state === "idle");
          if (!idle) throw new Error("Runtime limit reached. Stop another debug session first.");
          void this.release(idle.start.sessionId);
        }
        const warm = run?.state === "idle" && run.spec.group === spec.group ? run.adapter : undefined;
        clearTimeout(run?.timer);
        if (!warm) void this.release(sessionId);
        const active: Run = {
          start: message, spec, state: "preparing", pauseId: 0, evaluations: [], expansions: new Map(),
        };
        this.runs.set(sessionId, active);
        run = active;
        const emit = (event: DebugEvent) => this.receive(active, event);
        const adapter = warm ?? await this.create(spec, emit);
        if (this.runs.get(sessionId) !== active) return await adapter.dispose();
        active.adapter = adapter;
        adapter.onEvent = emit;
        if (!warm) await adapter.init();
        if (this.runs.get(sessionId) !== active) return await adapter.dispose();
        active.state = "running";
        await adapter.send({ ...payload, cmd });
        return;
      }
      if (!run?.adapter || run.state === "idle" || run.state === "preparing") return;
      if (cmd !== "setBreakpoints") {
        if (run.state !== "paused" || message.pauseId !== run.pauseId) return;
        if (cmd === "eval") run.evaluations.push(message);
        else if (cmd === "expand") run.expansions.set(payload.reqId!, message);
        else run.state = "running";
      }
      await run.adapter.send({ ...payload, cmd });
    } catch (error) {
      if (this.runs.get(sessionId) !== run) return;
      this.reply(message, { event: "error", message: String(error) });
      if (run) await this.release(sessionId);
    }
  }
}
