// SPDX-License-Identifier: Apache-2.0
// End-to-end verification of dbg_daemon.py inside unkernel using the freshly
// built base-thin.erofs (daemon at /opt/lc-debug/dbg_daemon.py).

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { createKernel, nodeFs } from "../../unkernel/js/node.ts";
import { buildCallPlan } from "../src/protocol/problem_spec.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UNKERNEL_DIR = path.resolve(process.env.UNKERNEL_DIR || path.resolve(__dirname, "../../unkernel"));
const EROFS = path.resolve(__dirname, "../assets/base-thin.erofs");
const WASM = path.join(UNKERNEL_DIR, "vendor/build/bundle/unkernel.wasm");
const SHARED_CASES = JSON.parse(
	fs.readFileSync(path.resolve(__dirname, "../compat/plan_cases.json"), "utf8"),
).cases;

class JsonLineClient {
	#writer;
	#reader;
	#encoder = new TextEncoder();
	#decoder = new TextDecoder();
	#buf = "";
	#lines = [];

	constructor(proc) {
		this.#writer = proc.stdin.getWriter();
		this.#reader = proc.stdout.getReader();
	}

	async send(obj) {
		await this.#writer.write(this.#encoder.encode(JSON.stringify(obj) + "\n"));
	}

	async recv() {
		while (this.#lines.length === 0) {
			const { value, done } = await this.#reader.read();
			if (done) {
				if (this.#buf.trim()) {
					const last = this.#buf.trim();
					this.#buf = "";
					return JSON.parse(last);
				}
				throw new Error("Unexpected EOF from daemon stdout");
			}
			this.#buf += this.#decoder.decode(value, { stream: true });
			let nl;
			while ((nl = this.#buf.indexOf("\n")) !== -1) {
				const line = this.#buf.slice(0, nl).trim();
				this.#buf = this.#buf.slice(nl + 1);
				if (line) this.#lines.push(line);
			}
		}
		return JSON.parse(this.#lines.shift());
	}

	async close() {
		try { await this.#writer.close(); } catch {}
		try { this.#reader.releaseLock(); } catch {}
	}
}

const TWO_SUM_META = {
	name: "twoSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

const TWO_SUM_CODE = `class Solution:
    def twoSum(self, nums: List[int], target: int) -> List[int]:
        seen = {}
        for i, x in enumerate(nums):
            print(f"checking {i}:{x}")
            need = target - x
            if need in seen:
                return [seen[need], i]
            seen[x] = i
        return []
`;

const SPIN_CODE = `class Solution:
    def spin(self) -> int:
        i = 0
        while True:
            i += 1
        return i
`;

const EXIT_CODE = `import sys

class Solution:
    def boom(self) -> int:
        print("before")
        sys.exit(3)
        return 0
`;

async function drainStream(readable) {
	const reader = readable.getReader();
	const dec = new TextDecoder();
	let out = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			out += dec.decode(value, { stream: true });
		}
	} catch {}
	return out + dec.decode();
}

async function main() {
	const vm = await createKernel({
		kernelUrl: WASM,
		distro: EROFS,
		mounts: { "/mnt/lc": { fs: nodeFs(__dirname), readOnly: true } },
	});

	try {
		const check = await vm.exec("ls", ["/opt/lc-debug/dbg_daemon.py"]);
		assert.equal(check.exitCode, 0, "daemon not in erofs");

		const proc = await vm.spawn("python3", ["-u", "/opt/lc-debug/dbg_daemon.py"], { pty: false, env: { LC_TIME_LIMIT: "2" } });
		const client = new JsonLineClient(proc);
		assert.equal((await client.recv()).event, "ready");
		console.log("[daemon] ready from base-thin.erofs");

		// twoSum with breakpoints and stdout delta
		await client.send({
			cmd: "start", metaData: TWO_SUM_META, code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9", breakpoints: [6],
		});
		const s1 = await client.recv();
		assert.equal(s1.event, "stopped");
		assert.equal(s1.line, 6);
		assert.equal(s1.locals.i, 0);
		assert.equal(s1.stdout, "checking 0:2\n");
		console.log("[twoSum] bp hit line 6, stdout delta ok");
		await client.send({ cmd: "continue" });
		const s2 = await client.recv();
		assert.equal(s2.line, 6);
		assert.equal(s2.stdout, "checking 1:7\n");
		console.log("[twoSum] second stop, delta ok");
		await client.send({ cmd: "continue" });
		const ex = await client.recv();
		assert.equal(ex.event, "exited");
		assert.deepEqual(ex.returnValue, [0, 1]);
		assert.equal(ex.stdout, "checking 0:2\nchecking 1:7\n");

		// Call-plan path (lc_runtime.py must be in the image): design problem.
		{
			const c = SHARED_CASES.find((x) => x.name === "design_min_stack");
			await client.send({
				cmd: "start", metaData: c.metaData, code: c.code.python, testCase: c.testCase,
				breakpoints: [], plan: buildCallPlan(c.metaData, c.testCase),
			});
			const exPlan = await client.recv();
			assert.equal(exPlan.event, "exited", JSON.stringify(exPlan));
			assert.equal(exPlan.error, null, exPlan.error);
			assert.deepEqual(exPlan.returnValue, c.expect.value);
			console.log("[ok] call-plan design problem (MinStack)");
		}
		console.log("[twoSum] exited with full stdout");

		// sys.exit must not kill the daemon
		await client.send({
			cmd: "start",
			metaData: { name: "boom", params: [], return: { type: "integer" } },
			code: EXIT_CODE, testCase: "",
		});
		const ex2 = await client.recv();
		assert.equal(ex2.event, "exited", JSON.stringify(ex2));
		assert.ok((ex2.error || "").includes("SystemExit"), ex2.error);
		assert.equal(ex2.stdout, "before\n");
		console.log("[sys.exit] caught:", (ex2.error || "").split("\n").at(-1));

		// blank/comment line breakpoint moves to next executable line
		const commentCode = `class Solution:
    def f(self, n: int) -> int:
        # a comment

        total = n * 2
        return total
`;
		await client.send({
			cmd: "start",
			metaData: { name: "f", params: [{ name: "n", type: "integer" }], return: { type: "integer" } },
			code: commentCode, testCase: "21", breakpoints: [3],
		});
		const s3 = await client.recv();
		assert.equal(s3.event, "stopped", JSON.stringify(s3));
		assert.equal(s3.line, 5, `bp on comment line 3 -> line 5, got ${s3.line}`);
		console.log("[breakpoint] comment-line bp -> line 5 ok");
		await client.send({ cmd: "continue" });
		const ex3 = await client.recv();
		assert.equal(ex3.returnValue, 42);

		// infinite loop: the wall-clock limit (2s here) stops the run even when
		// the host's cooperative scheduling prevents the stdin reader from
		// running; the daemon stays alive and quit then ends it.
		await client.send({
			cmd: "start",
			metaData: { name: "spin", params: [], return: { type: "integer" } },
			code: SPIN_CODE, testCase: "",
		});
		const t0 = performance.now();
		const exSpin = await Promise.race([
			client.recv(),
			new Promise((_, rej) => setTimeout(() => rej(new Error("spin not stopped in 15s")), 15000)),
		]);
		assert.equal(exSpin.event, "exited", JSON.stringify(exSpin));
		assert.equal(exSpin.error, "Time limit exceeded");
		console.log(`[limits] infinite loop -> Time limit exceeded in ${(performance.now() - t0).toFixed(0)} ms`);
		await client.send({ cmd: "quit" });
		// proc.ended does not always resolve in unkernel; verify via guest ps.
		let gone = false;
		for (let i = 0; i < 15; i++) {
			await new Promise((r) => setTimeout(r, 1000));
			const ps = await vm.exec("sh", ["-c", "ps | grep python3 | grep -v grep"]);
			if (!ps.stdout.trim()) { gone = true; break; }
		}
		assert.ok(gone, "daemon process still alive after quit");
		console.log("[abort] quit -> daemon process gone");

		// Fresh daemon: start-while-running + time limit
		const env = { LC_TIME_LIMIT: "3" };
		const proc2 = await vm.spawn("python3", ["-u", "/opt/lc-debug/dbg_daemon.py"], { pty: false, env });
		const client2 = new JsonLineClient(proc2);
		assert.equal((await client2.recv()).event, "ready");

		await client2.send({
			cmd: "start",
			metaData: { name: "spin", params: [], return: { type: "integer" } },
			code: SPIN_CODE, testCase: "",
		});
		await new Promise((r) => setTimeout(r, 400));
		await client2.send({
			cmd: "start", metaData: TWO_SUM_META, code: TWO_SUM_CODE,
			testCase: "[2,7]\n9",
		});
		const ex4 = await Promise.race([
			client2.recv(),
			new Promise((_, rej) => setTimeout(() => rej(new Error("start-while-running timed out")), 20000)),
		]);
		assert.equal(ex4.event, "exited", JSON.stringify(ex4));
		assert.deepEqual(ex4.returnValue, [0, 1]);
		console.log("[abort] start-while-running -> new run completed");

		await client2.send({
			cmd: "start",
			metaData: { name: "spin", params: [], return: { type: "integer" } },
			code: SPIN_CODE, testCase: "",
		});
		const ex5 = await Promise.race([
			client2.recv(),
			new Promise((_, rej) => setTimeout(() => rej(new Error("time limit not enforced")), 20000)),
		]);
		assert.equal(ex5.event, "exited");
		assert.equal(ex5.error, "Time limit exceeded");
		console.log("[limits] infinite loop -> Time limit exceeded");

		await client2.send({ cmd: "quit" });
		await client2.close();
		let gone2 = false;
		for (let i = 0; i < 15; i++) {
			await new Promise((r) => setTimeout(r, 1000));
			const ps = await vm.exec("sh", ["-c", "ps | grep python3 | grep -v grep"]);
			if (!ps.stdout.trim()) { gone2 = true; break; }
		}
		assert.ok(gone2, "daemon2 process still alive after quit");
		console.log("[exit] daemon2 gone after quit");

		console.log("\nALL ASSERTIONS PASSED!");
	} finally {
		try { vm.kill(); } catch {}
	}
	process.exit(0);
}

main().catch((err) => {
	console.error("TEST FAILED:", err);
	process.exit(1);
});
