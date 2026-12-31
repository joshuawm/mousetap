import type { LanguageDefinition } from "./registry.ts";

type DebugEvent = { event: string; reqId?: number; message?: string };
type Emit = (event: DebugEvent) => void;
type Message = {
  sessionId: string; runId: string; pauseId: number; requestId: number;
  cmd: string; payload: { language: string; reqId?: number; breakpoints?: number[] };
};
type Adapter = {
  init(): Promise<void>;
  send(command: object): Promise<void>;
  dispose(): Promise<void>;
  onEvent: Emit;
};
type Stop = {
  sent: boolean;
  requests: Message[];
  next?: { message: Message; spec: LanguageDefinition };
};
type Run = {
  spec: LanguageDefinition;
  start: Message;
  pauseId: number;
  state: "preparing" | "compiling" | "running" | "paused" | "idle";
  pendingBreakpoints?: number[];
  adapter?: Adapter;
  stopping?: Stop;
  timer?: ReturnType<typeof setTimeout>;
  evaluations: Message[];
  expansions: Map<number, Message>;
};

const IDLE_TIMEOUT = 5 * 60_000;
const STOP_TIMEOUT = 2_000;
const COMPILE_STOP_TIMEOUT = 60_000;

function withBreakpoints(message: Message, breakpoints: number[]): Message {
  return { ...message, payload: { ...message.payload, breakpoints } };
}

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

  private idle(run: Run) {
    const { sessionId } = run.start;
    run.state = "idle";
    run.evaluations.length = 0;
    run.expansions.clear();
    run.timer = setTimeout(() => void this.release(sessionId), IDLE_TIMEOUT);
  }

  private finishStop(run: Run, reusable: boolean) {
    const { sessionId } = run.start;
    if (this.runs.get(sessionId) !== run || !run.stopping) return;
    const { next, requests } = run.stopping;
    run.stopping = undefined;
    clearTimeout(run.timer);
    if (reusable) this.idle(run);
    else void this.release(sessionId);
    for (const request of requests) this.reply(request, { event: "cancelled" });
    if (next) void this.handle(next.message, next.spec);
  }

  private sendStop(run: Run) {
    if (!run.stopping || run.stopping.sent) return;
    run.stopping.sent = true;
    void run.adapter!.send({ cmd: "stop" }).catch(() => this.finishStop(run, false));
  }

  private stop(run: Run, request?: Message, next?: Stop["next"]) {
    if (run.stopping) {
      run.stopping.next = next;
      if (request) run.stopping.requests.push(request);
      return;
    }
    run.stopping = { sent: false, requests: request ? [request] : [], next };
    if (run.state === "preparing" || !run.spec.capabilities.reuseAfterExit) {
      this.finishStop(run, false);
      return;
    }
    const compiling = run.state === "compiling";
    run.timer = setTimeout(() => this.finishStop(run, false), compiling ? COMPILE_STOP_TIMEOUT : STOP_TIMEOUT);
    if (!compiling && (run.state === "paused" || run.spec.capabilities.stopWhileRunning)) this.sendStop(run);
  }

  private receive(run: Run, event: DebugEvent) {
    const { sessionId } = run.start;
    if (this.runs.get(sessionId) !== run) return;
    if (event.event === "prepared" && run.state === "compiling") {
      if (run.stopping) return this.finishStop(run, true);
      run.state = "running";
      void run.adapter!.send({ ...run.start.payload, cmd: "start" }).catch(error =>
        this.receive(run, { event: "error", message: String(error) }));
      return;
    }
    if (run.stopping) {
      if (event.event === "error") this.finishStop(run, false);
      else if (event.event === "stopped") this.sendStop(run);
      else if (event.event === "cancelled" || (event.event === "exited" && !run.stopping.sent)) {
        this.finishStop(run, true);
      }
      return;
    }
    if (run.state === "idle") {
      if (event.event === "error") void this.release(sessionId);
      return;
    }
    if (event.event === "evalResult" || event.event === "expandResult") {
      const request = event.event === "evalResult" ? run.evaluations.shift() : run.expansions.get(event.reqId!);
      if (event.event === "expandResult") run.expansions.delete(event.reqId!);
      if (request && request.pauseId === run.pauseId && run.state === "paused") this.reply(request, event);
      return;
    }
    if (event.event === "stopped") {
      run.pauseId++;
      run.state = "paused";
    }
    this.reply(run.start, event, run.pauseId);
    if (event.event === "exited" && run.spec.capabilities.reuseAfterExit) {
      this.idle(run);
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
    const currentId = run?.stopping?.next?.message.runId ?? run?.stopping?.requests.at(-1)?.runId ?? run?.start.runId;
    if (cmd !== "start" && (!run || currentId !== runId)) return;
    if (run && (cmd === "quit" || cmd === "stop")) {
      if (run.state === "idle") this.reply(message, { event: "cancelled" });
      else this.stop(run, message);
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
        if (run && run.spec.group === spec.group && run.state !== "idle" && run.state !== "preparing"
            && run.spec.capabilities.reuseAfterExit) {
          this.stop(run, undefined, { message, spec });
          return;
        }
        const warm = run?.state === "idle" && run.spec.group === spec.group ? run.adapter : undefined;
        if (warm) clearTimeout(run?.timer);
        else if (run?.stopping) {
          run.stopping.next = undefined;
          this.finishStop(run, false);
        } else if (run) void this.release(sessionId);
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
        if (warm) this.reply(message, { event: "reused" });
        else await adapter.init();
        if (this.runs.get(sessionId) !== active) return await adapter.dispose();
        if (spec.capabilities.prepareBeforeRun) {
          active.state = "compiling";
          await adapter.send({ ...active.start.payload, cmd, prepareOnly: true });
        } else {
          active.state = "running";
          await adapter.send({ ...active.start.payload, cmd });
        }
        return;
      }
      if (!run || run.state === "idle") return;
      if (cmd === "setBreakpoints") {
        const lines = payload.breakpoints ?? [];
        const next = run.stopping?.next;
        if (next) next.message = withBreakpoints(next.message, lines);
        else if (run.stopping) return;
        else if (run.state === "preparing" || run.state === "compiling") run.start = withBreakpoints(run.start, lines);
        else if (run.spec.capabilities.breakpointsOnResume) run.pendingBreakpoints = lines;
        else await run.adapter!.send({ ...payload, cmd });
        return;
      }
      if (!run.adapter || run.stopping || run.state !== "paused" || message.pauseId !== run.pauseId) return;
      const command = { ...payload, cmd };
      if (cmd === "eval") run.evaluations.push(message);
      else if (cmd === "expand") run.expansions.set(payload.reqId!, message);
      else {
        run.state = "running";
        if (run.pendingBreakpoints) {
          command.breakpoints = run.pendingBreakpoints;
          run.pendingBreakpoints = undefined;
        }
      }
      await run.adapter.send(command);
    } catch (error) {
      if (this.runs.get(sessionId) !== run) return;
      if (run?.stopping) return this.finishStop(run, false);
      this.reply(message, { event: "error", message: String(error) });
      if (run) await this.release(sessionId);
    }
  }
}
