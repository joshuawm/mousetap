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
  python: `class Counter:
    def __init__(self, seed): self.total = seed
    def add(self, nums):
        self.total += nums[0]
    def getValue(self): return self.total`,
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
  kotlin: `class Echo {
    fun echoList(head: ListNode?): ListNode? = head
    fun echoTree(root: TreeNode?): TreeNode? = root
    fun echoArray(nums: IntArray): IntArray = nums
}`,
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

function designRun(language, code, classname, methods, args, ctorTypes = [], ctorArgs = []) {
  const metaData = {
    classname, constructor: { params: ctorTypes.map(type => ({ type })) },
    methods: methods.map(([name, type, ...params]) => ({
      name, params: params.map(type => ({ type })), return: { type },
    })),
  };
  const names = [classname, ...metaData.methods.map(method => method.name)];
  return {
    cmd: "start", language, code, metaData, breakpoints: [],
    testCase: `${JSON.stringify(names)}\n${JSON.stringify([ctorArgs, ...args])}`,
  };
}

async function verifyPhpReuse(send, expect) {
  const code = `class Node {
    function value() { return 42; }
}
class Cache {
    private Node $node;
    function __construct() { $this->node = new Node(); }
    function get(): int {
        $queue = new SplQueue();
        $queue->enqueue($this->node);
        return $queue->dequeue()->value();
    }
}`;
  for (const value of [42, 42, 73]) {
    await send(designRun("php", code.replace("42", String(value)), "Cache", [["get", "integer"]], [[]]));
    assert.deepEqual((await expect("exited")).returnValue, [null, value]);
  }
  await send(designRun("php", code, "Missing", [], []));
  await expect("exited", /Class 'Missing' not found/);
  await send({ cmd: "start", language: "php", code: `<?php
declare(strict_types=1);
class Node {}
class Solution {
    function echoList(ListNode $head): ListNode { return new ListNode($head->val + 1, $head->next); }
}`, metaData: { name: "echoList", params: [{ type: "ListNode" }], return: { type: "ListNode" } },
    testCase: "[2,1]", breakpoints: [] });
  assert.deepEqual((await expect("exited")).returnValue, [3, 1]);
}

async function verifyNestedPage(language, send, expect) {
  const code = language === "ruby" ? `class Probe
  def page
    rows = Array.new(40) { [[[5]]] }
    table = rows.each_with_index.to_h { |row, index| [index, row] }
    rows.size + table.size
  end
end` : `class Probe {
    function page() {
        $rows = array_fill(0, 40, [[[5]]]);
        $table = array_fill(1, 40, [[[5]]]);
        return count($rows) + count($table);
    }
}`;
  await send({ ...designRun(language, code, "Probe", [["page", "integer"]], [[]]), breakpoints: [5] });
  const pause = await expect("stopped");
  for (const field of ["items", "entries"]) {
    const preview = Object.values(pause.locals).find(value => value[field]?.length && value.len === 40);
    assert.ok(preview?.ref, `${field} missing from nested preview`);
    await send({ cmd: "expand", ref: preview.ref, reqId: 9, start: 32, count: 1 });
    const page = (await expect("expandResult")).value[field];
    const leaf = item => (field === "entries" ? item[1] : item).items[0].items[0];
    assert.deepEqual(leaf(preview[field][0]).items, []);
    assert.deepEqual(leaf(page[0]).items, []);
    assert.ok(leaf(page[0]).ref);
  }
  await send({ cmd: "continue", breakpoints: [] });
  assert.deepEqual((await expect("exited")).returnValue, [null, 80]);
}

async function verifyGoLongs(send, expect) {
  const numbers = ["9007199254740993", "-9007199254740993", "9223372036854775807", "-9223372036854775808"];
  const check = `return seed == 9007199254740993 && nums[0] == seed && nums[1] == -seed &&
    nums[2] == 9223372036854775807 && nums[3] == -9223372036854775808`;
  const code = `type Probe struct {}
func Constructor() Probe { return Probe{} }
func (obj *Probe) Check(seed int64, nums []int64) bool { ${check} }`;
  const design = designRun("go", code, "Probe", [["check", "boolean", "long", "long[]"]],
    [[JSON.rawJSON(numbers[0]), numbers.map(number => JSON.rawJSON(number))]]);
  await send(design);
  assert.deepEqual((await expect("exited")).returnValue, [null, true]);
  const probe = { cmd: "start", language: "go", code: `func check(seed int64, nums []int64) bool { ${check} }`,
    metaData: { name: "check", params: [{ type: "long" }, { type: "list<long>" }], return: { type: "boolean" } },
    testCase: `${numbers[0]}\n[${numbers.join(",")}]`, breakpoints: [] };
  await send(probe);
  assert.equal((await expect("exited")).returnValue, true);
  for (const command of [design, probe]) {
    await send({ ...command, testCase: command.testCase.replace("9223372036854775807", "9223372036854775808") });
    await expect("exited", /out of range/);
  }
}

async function verifySwiftLabels(send, expect) {
  const code = `class Node {
    init(_ key: Int, _ value: Int) {}
    func add(_ value: Int) {}
}
struct Cache {
    var total: Int
    init(capacity: Int) { total = capacity }
    func text() -> String { return "}" }
    mutating func add(value: Int) -> Int { total += value; return total }
}`;
  await send(designRun("swift", code, "Cache", [["add", "integer", "integer"]], [[7]], ["integer"], [2]));
  assert.deepEqual((await expect("exited")).returnValue, [null, 9]);
}

async function verifyForkInput(language, send, expect) {
  const command = {
    cmd: "start", language, code: fixtures[language], metaData, breakpoints: [4],
    testCase: '["Counter","add","getValue"]\n[[5],[[6]],[]]',
  };
  await send(command, { cmd: "continue" });
  assert.equal((await expect("stopped")).line, 4);
  assert.deepEqual((await expect("exited")).returnValue, [null, null, 11]);
  await send(command);
  assert.equal((await expect("stopped")).line, 4);
  await send({ cmd: "stop" }, { ...command, breakpoints: [] });
  await expect("cancelled");
  assert.deepEqual((await expect("exited")).returnValue, [null, null, 11]);
  if (language === "python") {
    await send(command, { cmd: "setBreakpoints", breakpoints: [] });
    assert.deepEqual((await expect("exited")).returnValue, [null, null, 11]);
    const loop = {
      cmd: "start", language, breakpoints: [6], testCase: "1500",
      metaData: { name: "answer", params: [{ type: "integer" }], return: { type: "integer" } },
      code: `class Solution:
    def answer(self, count):
        total = 0
        for index in range(count):
            total += 1
        return total`,
    };
    await send(loop, { cmd: "continue" });
    assert.equal((await expect("stopped")).line, 6);
    assert.equal((await expect("exited")).returnValue, 1500);
  } else {
    await send({ cmd: "stop" }, { ...command, breakpoints: [] });
    await expect("cancelled");
    assert.deepEqual((await expect("exited")).returnValue, [null, null, 11]);
  }
}

async function verifyDartAbort(send, expect) {
  const values = Array.from({ length: 70 }, (_, index) => index + 1);
  const command = { cmd: "start", language: "dart", code: fixtures.dart, metaData, breakpoints: [4],
    testCase: '["Counter","add","getValue"]\n' + JSON.stringify([[9], [values], []]) };
  await send(command);
  const first = await expect("stopped");
  const ref = Object.values(first.locals).find(value => value.len === values.length)?.ref;
  assert.ok(ref != null);
  await send({ cmd: "stop" });
  await expect("cancelled");
  await send({ ...command, breakpoints: [], testCase: '["Counter","add","getValue"]\n[[23],[[7]],[]]' });
  assert.deepEqual((await expect("exited")).returnValue, [null, null, 30]);
  await send(command);
  assert.equal((await expect("stopped")).line, 4);
  await send({ cmd: "expand", ref, reqId: 10, start: 32, count: 1 });
  await expect("expandResult", /invalid ref/i);
  await send({ cmd: "continue", breakpoints: [] });
  assert.deepEqual((await expect("exited")).returnValue, [null, null, 10]);

  const probe = {
    cmd: "start", language: "dart", testCase: "0", breakpoints: [],
    metaData: { name: "answer", params: [{ type: "integer" }], return: { type: "integer" } },
    code: `class Solution {
  static bool visited = false;
  int answer(int seed) {
    if (visited) throw StateError('worker reused');
    visited = true;
    if (seed < 0) throw StateError('negative');
    if (seed == 0) { while (true) {} }
    print(seed);
    return seed + 1;
  }
}`,
  };
  await send({ ...probe, prepareOnly: true, code: probe.code.replace("seed + 1", "missingValue") });
  await expect("exited", /missingValue/);
  await send({ ...probe, prepareOnly: true });
  await expect("prepared");
  await send(probe, { cmd: "stop" });
  await expect("cancelled");
  await send({ ...probe, breakpoints: [7] });
  assert.equal((await expect("stopped")).line, 7);
  await send({ cmd: "continue", breakpoints: ["invalid"] });
  await expect("exited", /int/);
  await send({ ...probe, breakpoints: [7] });
  assert.equal((await expect("stopped")).line, 7);
  await send({ cmd: "continue", breakpoints: [] });
  await new Promise(resolve => setTimeout(resolve, 300));
  await send({ cmd: "stop" });
  await expect("cancelled");
  await send({ ...probe, testCase: "-1" });
  assert.equal((await expect("exited", /negative/)).line, 6);
  await send({ cmd: "stop" });
  await expect("cancelled");
  await send({ ...probe, testCase: "41" });
  const result = await expect("exited");
  assert.equal(result.returnValue, 42);
  assert.equal(result.stdout.trim(), "41");

  const timer = {
    ...probe,
    code: `import 'dart:async';
class Solution {
  int answer(int seed) {
    print(seed);
    if (seed == 0) Timer.periodic(Duration(seconds: 1), (_) {});
    if (seed == 1) Timer(Duration(milliseconds: 100), () => print('later'));
    return seed + 42;
  }
}`,
  };
  await send(timer);
  const lingering = await expect("exited");
  assert.equal(lingering.returnValue, 42);
  assert.equal(lingering.stdout.trim(), "0");
  await send({ ...timer, testCase: "1" });
  const delayed = await expect("exited");
  assert.equal(delayed.returnValue, 43);
  assert.equal(delayed.stdout.trim(), "1\nlater");
}

async function verifyRustBorrows(send, expect) {
  const code = `struct Node;
impl Node {
    fn new(seed: String) -> Self { Self }
    fn add(&self, nums: Vec<i32>) {}
}
struct Cache(i32);
impl Cache {
    fn new(seed: &str) -> Self { Self(seed.len() as i32) }
}
impl Cache {
    fn add(&mut self, first: &Vec<i32>, second: &[i32], third: &mut [i32], extra: i32) -> i32 {
        third[0] += extra;
        self.0 += first[0] + second[0] + third[0];
        self.0
    }
}`;
  const command = designRun("rust", code, "Cache", [
    ["add", "integer", "integer[]", "integer[]", "integer[]", "integer"],
  ], [[[2], [3], [4], 5]], ["string"], ["ok"]);
  command.testCase = '["Cache","add","add"]\n[["ok"],[[2],[3],[4],5],[[1],[2],[3],4]]';
  await send(command);
  assert.deepEqual((await expect("exited")).returnValue, [null, 16, 26]);
}

async function verifyOverloads(language, send, expect) {
  const code = language === "kotlin" ? `class Probe(private val seed: Int) {
    constructor(text: String) : this(-1)
    fun add(value: String): Int { return -1 }
    fun add(value: Any): Int { return -2 }
    fun add(value: Int): Int { return listOf(value).map { it + seed }.first() + "{".length }
    fun text(): String = listOf(1).joinToString { "{" }
    fun total(): Int {
        val start = "}"
        return start.length + seed
    }
}` : `class Probe(seed: Int) {
    def this(text: String) = this(-1)
    def add(value: String): Int = -1
    def add(value: Any): Int = -2
    def add(value: Int): Int = seed + value + 1
    def text(): String = "{"
    def total(): Int = seed + 1
}`;
  const command = designRun(language, code, "Probe",
    [["add", "integer", "integer"], ["text", "string"], ["total", "integer"]],
    [[7], [], []], ["integer"], [2]);
  if (language === "kotlin") command.breakpoints = [5, 9];
  await send(command);
  for (const line of command.breakpoints) {
    assert.equal((await expect("stopped")).line, line);
    await send({ cmd: "continue" });
  }
  assert.deepEqual((await expect("exited")).returnValue, [null, 10, "{", 3]);
}

async function verifyReturns(language, send, expect) {
  const list = Array.from({ length: 66 }, (_, i) => i + 1);
  const tree = [8, null, 13, 10, ...list];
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
  await expect("cancelled");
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
  const send = (...commands) => runtime.input.write(commands.map(command => JSON.stringify(runtimeCommand(command)) + "\n").join(""));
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
        if (["python", "go", "c", "rust", "swift"].includes(language)) await send({ cmd: "setBreakpoints", breakpoints: [] });
        await send({ cmd: "continue", breakpoints: [] });
      }
      const exit = await expect("exited");
      assert.deepEqual(exit.returnValue, [null, null, seed + 1, null, seed + 8]);
      if (language === "scala") {
        assert.deepEqual((stdout + exit.stdout).trim().split(/\r?\n/),
          [`seed=${seed}`, `total=${seed + 1}`, `total=${seed + 8}`]);
      }
    }
    if (language === "php") await verifyPhpReuse(send, expect);
    if (["python", "ruby"].includes(language)) await verifyForkInput(language, send, expect);
    if (language === "dart") await verifyDartAbort(send, expect);
    if (["ruby", "php"].includes(language)) await verifyNestedPage(language, send, expect);
    if (language === "go") await verifyGoLongs(send, expect);
    if (language === "rust") await verifyRustBorrows(send, expect);
    if (language === "swift") await verifySwiftLabels(send, expect);
    if (["kotlin", "scala"].includes(language)) await verifyOverloads(language, send, expect);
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
