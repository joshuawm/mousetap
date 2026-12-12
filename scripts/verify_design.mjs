import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { kernel, sdk, root } from "./sdk.mjs";
import { languages } from "../src/core/registry.ts";
import { runtimeCommand } from "../src/protocol/runtime_command.js";

const fixtures = {
  go: `type Counter struct { total int }
func Constructor(seed int) Counter { return Counter{seed} }
func (obj *Counter) Add(nums []int) {
    obj.total += nums[0]
}
func (obj *Counter) GetValue() int { return obj.total }`,
  c: `typedef struct { int total; } Counter;
Counter* counterCreate(int seed) { Counter *obj = malloc(sizeof *obj); obj->total = seed; return obj; }
void counterAdd(Counter *obj, int *nums, int numsSize) {
    obj->total += nums[0];
}
int counterGetValue(Counter *obj) { return obj->total; }
void counterFree(Counter *obj) { free(obj); }`,
  rust: `struct Counter { total: i32 }
impl Counter { fn new(seed: i32) -> Self { Self { total: seed } }
    fn add(&mut self, nums: Vec<i32>) {
        self.total += nums[0];
    }
    fn get_value(&self) -> i32 { self.total }
}`,
  swift: `class Counter { var total: Int
    init(_ seed: Int) { total = seed }
    func add(_ nums: [Int]) {
        total += nums[0]
    }
    func getValue() -> Int { return total }
}`,
  php: `class Counter { private $total;
    function __construct($seed) { $this->total = $seed; }
    function add($nums) {
        $this->total += $nums[0];
    }
    function getValue() { return $this->total; }
}`,
  ruby: `class Counter
  def initialize(seed); @total = seed; end
  def add(nums)
    @total += nums[0]
  end
  def get_value; @total; end
end`,
  kotlin: `class Counter(seed: Int) {
    private var total = seed
    fun add(nums: IntArray) {
        total += nums[0]
    }
    fun getValue(): Int { return total }
}`,
  scala: `class Counter(seed: Int) {
    private var total = seed; println("seed=" + seed)
    def add(nums: Array[Int]): Unit = {
        total += nums(0)
        println("total=" + total)
    }
    def getValue(): Int = total
}`,
  csharp: `public class Counter { int total;
    public Counter(int seed) { total = seed; }
    public void Add(int[] nums) {
        total += nums[0];
    }
    public int GetValue() { return total; }
}`,
  dart: `class Counter { int total;
  Counter(this.total);
  void add(List<int> nums) {
    total += nums[0];
  }
  int getValue() { return total; }
}`,
  erlang: `init(Seed) -> put(total, Seed).
get_value() -> get(total).
add(Nums) ->
    put(total, get(total) + hd(Nums)).`,
  elixir: `defmodule Counter do
  def init(seed), do: Process.put(:total, seed)
  def add(nums) do
    Process.put(:total, Process.get(:total) + hd(nums))
  end
  def get_value(), do: Process.get(:total)
end`,
  racket: `(define counter% (class object%
  (init-field total) (super-new)
  (define/public (add nums)
    (set! total (+ total (car nums))))
  (define/public (get-value) total)))`,
};

const metaData = {
  classname: "Counter", constructor: { params: [{ type: "integer" }] },
  methods: [
    { name: "add", params: [{ type: "integer[]" }], return: { type: "void" } },
    { name: "getValue", params: [], return: { type: "integer" } },
  ],
};

const echoes = {
  elixir: `defmodule Echo do
  def init(), do: :ok
  def echo_list(head), do: head
  def echo_tree(root), do: root
  def echo_array(nums), do: nums
end`,
  erlang: `init() -> ok.
echo_list(Head) -> Head.
echo_tree(Root) -> Root.
echo_array(Nums) -> Nums.`,
  racket: `(define echo% (class object%
  (super-new)
  (define/public (echo-list head) head)
  (define/public (echo-tree root) root)
  (define/public (echo-array nums) nums)))`,
};

function designRun(language, code, classname, methods, args) {
  const metaData = {
    classname, constructor: { params: [] },
    methods: methods.map(([name, type, ...params]) => ({
      name, params: params.map(type => ({ type })), return: { type },
    })),
  };
  const names = [classname, ...metaData.methods.map(method => method.name)];
  return {
    cmd: "start", language, code, metaData, breakpoints: [],
    testCase: `${JSON.stringify(names)}\n${JSON.stringify([[], ...args])}`,
  };
}

async function verifyReturns(language, send, expect) {
  const list = [3, 1, 4];
  const tree = [8, null, 13, 10];
  const array = Array.from({ length: 70 }, (_, index) => index);
  await send(designRun(language, echoes[language], "Echo", [
    ["echoList", "ListNode", "ListNode"],
    ["echoTree", "TreeNode", "TreeNode"],
    ["echoArray", "integer[]", "integer[]"],
  ], [[list], [tree], [array]]));
  assert.deepEqual((await expect("exited")).returnValue, [null, list, tree, array]);
}

async function verifyElixirReuse(send, expect) {
  const probe = `defmodule Probe do
  def init(), do: :ok
  def loaded(), do: :code.is_loaded(Counter) != false
end`;
  await send(designRun("elixir", probe, "Probe", [["loaded", "boolean"]], [[]]));
  assert.deepEqual((await expect("exited")).returnValue, [null, false]);
  const changed = `defmodule Counter do
  def init(), do: :ok
  def version(), do: "new"
end`;
  await send(designRun("elixir", changed, "Counter", [["getValue", "integer"]], [[]]));
  await expect("exited", /Unknown method getValue/);
  await send(designRun("elixir", changed, "Counter", [["version", "string"]], [[]]));
  assert.deepEqual((await expect("exited")).returnValue, [null, "new"]);
}

async function verifyScalaExceptions(send, expect) {
  const code = `class Probe {
  def fail(): Int = throw new LcScalaDaemon.TimeLimit()
}`;
  await send(designRun("scala", code, "Probe", [["fail", "integer"]], [[]]));
  await expect("exited", /^Time limit exceeded$/);
  await send(designRun("scala", "class Probe { throw new LcScalaDaemon.TimeLimit() }", "Probe", [], []));
  await expect("exited", /^Time limit exceeded$/);
  await send({ cmd: "start", language: "scala", metaData, code: fixtures.scala,
    testCase: '["Counter","add"]\n[[1],[[2]]]', breakpoints: [4] });
  await expect("stopped");
  await send({ cmd: "quit" });
  await send({ cmd: "start", language: "scala", code: `object Solution {
    def next(seed: Int): Int = {
      println("recovered")
      seed + 1
    }
  }`, metaData: { name: "next", params: [{ type: "integer" }], return: { type: "integer" } },
    testCase: "41", breakpoints: [] });
  const result = await expect("exited");
  assert.equal(result.returnValue, 42);
  assert.equal(result.stdout.trim(), "recovered");
}

async function launch(language) {
  if (language === "go") {
    const child = spawn(process.env.GO_DEBUG || "/tmp/lcdbg-build/go_dbg", [], { stdio: ["pipe", "pipe", "inherit"] });
    return { input: child.stdin, output: child.stdout, stop: () => child.kill() };
  }
  const { guest } = languages.find(spec => spec.id === language);
  const asset = name => readFileSync(`${root}/assets/${name}`);
  const restore = sdk.decodeSnapshot(inflateRawSync(asset(guest.snapshot)));
  const distro = await sdk.openDistroDisk(`${root}/assets/${guest.image}`);
  const disk = distro.snapshotState();
  assert.equal(restore.disks[0].identity, disk.identity);
  restore.disks[0].stamp = disk.stamp;
  const vm = await sdk.createKernel({ kernel, distro, memoryMiB: guest.memoryMiB, restore });
  const hostModules = {};
  for (const id of guest.hostModules) {
    hostModules[id] = await sdk.prepareWasiModule(inflateRawSync(asset(`${id}.wasm.dr`)));
  }
  if (guest.hostModules.length) sdk.serveWasiPrograms(vm.vsock, { hostModules });
  const tty = await vm.attach(restore.ttys[0].id);
  return { input: tty, output: Readable.fromWeb(tty.output), stop: () => vm.stop() };
}

async function verify(language) {
  const runtime = await launch(language);
  const lines = createInterface({ input: runtime.output });
  await new Promise(resolve => setTimeout(resolve, 350));
  const events = lines[Symbol.asyncIterator]();
  const send = command => runtime.input.write(JSON.stringify(runtimeCommand(command)) + "\n");
  async function expect(name, expectedError) {
    for (;;) {
      const line = await events.next();
      assert.ok(!line.done, "unexpected daemon EOF");
      if (!line.value.startsWith("{")) continue;
      const event = JSON.parse(line.value);
      if (!event.event || ["ready", "status"].includes(event.event)) continue;
      assert.equal(event.event, name, JSON.stringify(event).slice(0, 800));
      if (expectedError) assert.match(event.error ?? "", expectedError);
      else assert.ok(!event.error, event.error);
      return event;
    }
  }
  try {
    for (const seed of [5, 23]) {
      let stdout = "";
      const nums = Array.from({ length: 70 }, (_, index) => index + 1);
      const testCase = '["Counter","add","getValue","add","getValue"]\n' +
        JSON.stringify([[seed], [nums], [], [[7]], []]);
      await send({ cmd: "start", language, metaData, code: fixtures[language], testCase, breakpoints: seed === 5 ? [4] : [] });
      if (seed === 5) {
        const pause = await expect("stopped");
        stdout += pause.stdout;
        assert.equal(pause.line, 4);
        if (!["c", "rust", "swift"].includes(language)) {
          const seq = Object.values(pause.locals).find(value => value.len === nums.length);
          assert.ok(seq?.ref != null, JSON.stringify(pause.locals).slice(0, 300));
          await send({ cmd: "expand", ref: seq.ref, reqId: 42, start: 32, count: 3 });
          const result = await expect("expandResult");
          assert.equal(result.reqId, 42);
          assert.deepEqual(result.value.items.map(item => item.v), ["33", "34", "35"]);
        }
        if (["go", "c", "rust", "swift"].includes(language)) await send({ cmd: "setBreakpoints", breakpoints: [] });
        await send({ cmd: "continue", breakpoints: [] });
      }
      const exit = await expect("exited");
      assert.deepEqual(exit.returnValue, [null, null, seed + 1, null, seed + 8]);
      if (language === "scala") {
        assert.deepEqual((stdout + exit.stdout).trim().split(/\r?\n/),
          [`seed=${seed}`, `total=${seed + 1}`, `total=${seed + 8}`]);
      }
    }
    if (language === "scala") await verifyScalaExceptions(send, expect);
    if (language === "elixir") await verifyElixirReuse(send, expect);
    if (echoes[language]) await verifyReturns(language, send, expect);
  } finally {
    lines.close();
    await runtime.stop();
  }
}

let failed = false;
for (const language of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(fixtures)) {
  const timeout = setTimeout(() => { console.error(`${language}: timeout`); process.exit(1); }, language === "scala" ? 360000 : 180000);
  try {
    await verify(language);
    console.log(`${language}: PASS`);
  } catch (error) {
    failed = true;
    console.error(`${language}: ${error.stack}`);
  } finally {
    clearTimeout(timeout);
  }
}
process.exit(failed ? 1 : 0);
