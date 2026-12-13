// SPDX-License-Identifier: Apache-2.0
// End-to-end verification of LcJavaDaemon abort/limits/edge cases inside unkernel
// (Alpine + openjdk21-jdk from assets/lang-java.erofs).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, fetchDistro, nodeFs } from "../../unkernel/js/node.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EROFS_PATH = path.resolve(__dirname, "../assets/lang-java.erofs");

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
				throw new Error("Unexpected EOF from LcJavaDaemon stdout");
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

async function drainStream(readable) {
	const reader = readable.getReader();
	const dec = new TextDecoder();
	let out = "";
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		out += dec.decode(value, { stream: true });
	}
	return out + dec.decode();
}

const SPIN_CODE = `class Solution {
    public int spin() {
        int i = 0;
        while (true) {
            i++;
        }
    }
}
`;

const TWO_SUM_META = {
	name: "twoSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

const TWO_SUM_CODE = `class Solution {
    public int[] twoSum(int[] nums, int target) {
        Map<Integer, Integer> seen = new HashMap<>();
        for (int i = 0; i < nums.length; i++) {
            int need = target - nums[i];
            if (seen.containsKey(need)) {
                return new int[] { seen.get(need), i };
            }
            seen.put(nums[i], i);
        }
        return new int[0];
    }
}
`;

const MULTI_DECL_CODE = `class Solution {
    public int f(int[] nums) {
        int best = 0, start = 0;
        int x, y;
        x = nums[0];
        best += x;
        return best;
    }
}
`;

const EXIT_CODE = `class Solution {
    public int f() {
        System.out.println("before");
        System.exit(3);
        return 1;
    }
}
`;

const OVERLOAD_CODE = `class Solution {
    public String f(int x) {
        return "int:" + x;
    }
    public String f(String s) {
        return "str:" + s;
    }
}
`;

async function main() {
	assert.ok(fs.existsSync(EROFS_PATH), "lang-java.erofs missing");
	const vm = await createKernel({
		distro: EROFS_PATH,
		mounts: { "/mnt/lc-java": { fs: nodeFs(__dirname), readOnly: true } },
	});

	try {
		const proc = await vm.spawn("java", [
			"-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1",
			"-cp", "/opt/lc-debug/java", "LcJavaDaemon",
		], { pty: false, env: { LC_TIME_LIMIT: "2" } });
		const stderrPromise = drainStream(proc.stderr);
		const client = new JsonLineClient(proc);

		const ready = await client.recv();
		assert.equal(ready.event, "ready");

		// 1. Infinite loop + quit: daemon must die promptly.
		console.log("== infinite loop + quit ==");
		await client.send({ cmd: "start", metaData: { name: "spin", params: [], return: { type: "integer" } }, code: SPIN_CODE, testCase: "" });
		await new Promise((r) => setTimeout(r, 500));
		const t0 = performance.now();
		await client.send({ cmd: "quit" });
		const status = await Promise.race([
			proc.ended,
			new Promise((_, rej) => setTimeout(() => rej(new Error("daemon did not quit in 15s")), 15000)),
		]);
		console.log(`  daemon quit in ${(performance.now() - t0).toFixed(0)} ms, status=${JSON.stringify(status)}`);
		assert.equal(status.type, "exit");
		await client.close();

		// 2. Fresh daemon: start while running, System.exit, multi-decl, overload, time limit.
		console.log("== start while running ==");
		const proc2 = await vm.spawn("java", [
			"-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1",
			"-cp", "/opt/lc-debug/java", "LcJavaDaemon",
		], { pty: false, env: { LC_TIME_LIMIT: "2" } });
		const client2 = new JsonLineClient(proc2);
		const stderrPromise2 = drainStream(proc2.stderr);
		assert.equal((await client2.recv()).event, "ready");

		await client2.send({ cmd: "start", metaData: { name: "spin", params: [], return: { type: "integer" } }, code: SPIN_CODE, testCase: "" });
		await new Promise((r) => setTimeout(r, 500));
		const t1 = performance.now();
		await client2.send({ cmd: "start", metaData: TWO_SUM_META, code: TWO_SUM_CODE, testCase: "[2,7]\n9" });
		const abortedRun = await Promise.race([
			client2.recv(),
			new Promise((_, rej) => setTimeout(() => rej(new Error("start-while-running timed out")), 20000)),
		]);
		console.log(`  aborted spin and ran twoSum in ${(performance.now() - t1).toFixed(0)} ms`);
		console.log("  start-while-running event:", JSON.stringify(abortedRun).slice(0, 300));
		assert.equal(abortedRun.event, "exited");
		assert.deepEqual(abortedRun.returnValue, [0, 1]);

		// Daemon still usable.
		await client2.send({ cmd: "start", metaData: TWO_SUM_META, code: TWO_SUM_CODE, testCase: "[3,4]\n7" });
		const again = await client2.recv();
		assert.equal(again.event, "exited");
		assert.deepEqual(again.returnValue, [0, 1]);
		console.log("  daemon usable after abort");

		console.log("== System.exit ==");
		await client2.send({ cmd: "start", metaData: { name: "f", params: [], return: { type: "integer" } }, code: EXIT_CODE, testCase: "" });
		const exitEv = await client2.recv();
		assert.equal(exitEv.event, "exited");
		assert.equal(exitEv.error, "System.exit(3) called");
		assert.equal(exitEv.stdout, "before\n");
		console.log("  System.exit(3) -> exited{error:", JSON.stringify(exitEv.error) + "}");

		console.log("== multi-decl ==");
		await client2.send({
			cmd: "start",
			metaData: { name: "f", params: [{ name: "nums", type: "integer[]" }], return: { type: "integer" } },
			code: MULTI_DECL_CODE,
			testCase: "[5]",
		});
		const md = await client2.recv();
		assert.equal(md.event, "exited", JSON.stringify(md));
		assert.equal(md.error, null, JSON.stringify(md));
		assert.equal(md.returnValue, 5);
		console.log("  multi-decl compiles and runs");

		console.log("== overload resolution ==");
		await client2.send({
			cmd: "start",
			metaData: { name: "f", params: [{ name: "x", type: "string" }], return: { type: "string" } },
			code: OVERLOAD_CODE,
			testCase: "\"hello\"",
		});
		const ovl = await client2.recv();
		assert.equal(ovl.returnValue, "str:hello", JSON.stringify(ovl));
		await client2.send({
			cmd: "start",
			metaData: { name: "f", params: [{ name: "x", type: "integer" }], return: { type: "string" } },
			code: OVERLOAD_CODE,
			testCase: "5",
		});
		const ovl2 = await client2.recv();
		assert.equal(ovl2.returnValue, "int:5", JSON.stringify(ovl2));
		console.log("  overloads resolved by metaData types");

		console.log("== time limit ==");
		await client2.send({ cmd: "start", metaData: { name: "spin", params: [], return: { type: "integer" } }, code: SPIN_CODE, testCase: "" });
		const tl = await Promise.race([
			client2.recv(),
			new Promise((_, rej) => setTimeout(() => rej(new Error("time limit not enforced in 20s")), 20000)),
		]);
		assert.equal(tl.event, "exited");
		assert.equal(tl.error, "Time limit exceeded");
		console.log("  infinite loop -> exited{error: Time limit exceeded}");


		await client2.send({ cmd: "quit" });
		await client2.close();
		const st2 = await proc2.ended;
		const err2 = await stderrPromise2;
		if (err2.trim()) console.error(`[daemon stderr]\n${err2}`);
		assert.equal(st2.type, "exit");
		assert.equal(st2.code, 0);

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
