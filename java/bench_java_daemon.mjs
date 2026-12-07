// SPDX-License-Identifier: MIT
// Copyright (c) 2026 unkernel / lc-debug contributors
//
// End-to-end benchmark & verification of the resident single-JVM Java LeetCode
// debugger inside unkernel (Alpine + openjdk21-jdk).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, directBackend, fetchDistro, nodeFs } from "../../unkernel/js/node.ts";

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
		const payload = JSON.stringify(obj) + "\n";
		await this.#writer.write(this.#encoder.encode(payload));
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
		try {
			await this.#writer.close();
		} catch {}
		try {
			this.#reader.releaseLock();
		} catch {}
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

function fmtMs(ms) {
	return `${ms.toFixed(1)} ms`;
}

const TWO_SUM_META = {
	name: "twoSum",
	params: [
		{ name: "nums", type: "integer[]" },
		{ name: "target", type: "integer" },
	],
	return: { type: "integer[]" },
};

// Line numbers (1-based):
// 1: class Solution {
// 2:     public int[] twoSum(int[] nums, int target) {
// 3:         Map<Integer, Integer> seen = new HashMap<>();
// 4:         for (int i = 0; i < nums.length; i++) {
// 5:             System.out.println("checking " + i + ":" + nums[i]);
// 6:             int need = target - nums[i];
// 7:             if (seen.containsKey(need)) {
// 8:                 return new int[] { seen.get(need), i };
// 9:             }
// 10:            seen.put(nums[i], i);
// 11:        }
// 12:        return new int[0];
// 13:    }
// 14: }
const TWO_SUM_CODE = `class Solution {
    public int[] twoSum(int[] nums, int target) {
        Map<Integer, Integer> seen = new HashMap<>();
        for (int i = 0; i < nums.length; i++) {
            System.out.println("checking " + i + ":" + nums[i]);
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

const INVERT_TREE_META = {
	name: "invertTree",
	params: [{ name: "root", type: "TreeNode" }],
	return: { type: "TreeNode" },
};

// Line numbers (1-based):
// 1: class Solution {
// 2:     public TreeNode invertTree(TreeNode root) {
// 3:         if (root == null) {
// 4:             return null;
// 5:         }
// 6:         TreeNode left = invertTree(root.left);
// 7:         TreeNode right = invertTree(root.right);
// 8:         root.left = right;
// 9:         root.right = left;
// 10:        return root;
// 11:    }
// 12: }
const INVERT_TREE_CODE = `class Solution {
    public TreeNode invertTree(TreeNode root) {
        if (root == null) {
            return null;
        }
        TreeNode left = invertTree(root.left);
        TreeNode right = invertTree(root.right);
        root.left = right;
        root.right = left;
        return root;
    }
}
`;

async function main() {
	const useErofs = !process.argv.includes("--fresh-alpine") && fs.existsSync(EROFS_PATH);
	const devMode = process.argv.includes("--dev");
	const jvmFlagsArg = process.argv.find((a) => a.startsWith("--jvm-flags="));
	const jvmFlags = jvmFlagsArg
		? jvmFlagsArg.slice("--jvm-flags=".length).split(/\s+/).filter(Boolean)
		: ["-XX:TieredStopAtLevel=1", "-XX:CICompilerCount=1"];
	const tBoot0 = performance.now();
	const distro = useErofs ? EROFS_PATH : await fetchDistro("alpine");
	console.log(`[boot] distro=${useErofs ? EROFS_PATH : "alpine (fresh)"} jvmFlags=${JSON.stringify(jvmFlags)}`);

	const vm = await createKernel({
		distro,
		net: useErofs ? undefined : directBackend(),
		mounts: {
			"/mnt/lc-java": { fs: nodeFs(__dirname), readOnly: true },
		},
	});

	try {
		const uname = await vm.exec("uname", ["-a"]);
		const bootMs = performance.now() - tBoot0;
		console.log(`[boot] ${uname.stdout.trim()} (${fmtMs(bootMs)})`);

		let cpDir = "/opt/lc-debug/java";
		if (!useErofs) {
			const tApk0 = performance.now();
			const setupSh = `
set -e
if ! grep -q '^[^#].*community' /etc/apk/repositories; then
    MAIN_URL=$(grep '^[^#].*/main' /etc/apk/repositories | head -n 1)
    echo "$MAIN_URL" | sed 's|/main$|/community|' >> /etc/apk/repositories
fi
apk add --no-cache openjdk21-jdk >/dev/null
mkdir -p /opt/lc-debug/java
javac -d /opt/lc-debug/java /mnt/lc-java/TreeNode.java /mnt/lc-java/ListNode.java /mnt/lc-java/LcJavaDaemon.java
`;
			const setupRes = await vm.exec("sh", ["-c", setupSh], { user: "root" });
			assert.equal(setupRes.exitCode, 0, `JDK setup/compile failed:\n${setupRes.stdout}\n${setupRes.stderr}`);
			console.log(`[setup] apk add openjdk21-jdk + javac LcJavaDaemon.java in ${fmtMs(performance.now() - tApk0)}`);
		} else if (devMode) {
			cpDir = "/tmp/lc-java";
			const tComp0 = performance.now();
			const compRes = await vm.exec("sh", [
				"-c",
				"mkdir -p /tmp/lc-java && javac -J-XX:TieredStopAtLevel=1 -J-XX:CICompilerCount=1 -d /tmp/lc-java /mnt/lc-java/TreeNode.java /mnt/lc-java/ListNode.java /mnt/lc-java/LcJavaDaemon.java",
			]);
			assert.equal(compRes.exitCode, 0, `dev javac failed:\n${compRes.stdout}\n${compRes.stderr}`);
			console.log(`[dev] compiled LcJavaDaemon.java into /tmp/lc-java in ${fmtMs(performance.now() - tComp0)}`);
		} else {
			const check = await vm.exec("ls", ["/opt/lc-debug/java/LcJavaDaemon.class"]);
			assert.equal(check.exitCode, 0, `Missing precompiled LcJavaDaemon.class in erofs: ${check.stderr}`);
		}

		const verRes = await vm.exec("java", ["-version"]);
		console.log(`[java] ${(verRes.stderr || verRes.stdout).trim().split("\n")[0]}`);

		// ------------------------------------------------------------------
		// Boot ONE resident JVM daemon
		// ------------------------------------------------------------------
		console.log(`\n=== Starting Resident Java Debug Daemon (java ${jvmFlags.join(" ")}) ===`);
		const tCold0 = performance.now();
		const env = process.argv.includes("--timing") ? { LC_DEBUG_TIMING: "1" } : undefined;
		const proc = await vm.spawn("java", [...jvmFlags, "-cp", cpDir, "LcJavaDaemon"], { pty: false, env });
		const stderrPromise = drainStream(proc.stderr);
		const client = new JsonLineClient(proc);

		const readyEv = await client.recv();
		const coldStartupMs = performance.now() - tCold0;
		assert.equal(readyEv.event, "ready", `Expected ready event, got ${JSON.stringify(readyEv)}`);
		console.log(`  Cold JVM daemon startup (spawn -> ready): ${fmtMs(coldStartupMs)}`);

		const stepLatencies = [];

		// ------------------------------------------------------------------
		// Run #1: twoSum (breakpoint, eval, stepOver, live setBreakpoints, stdout)
		// ------------------------------------------------------------------
		console.log("\n=== Run #1: twoSum ===");
		const tRun1 = performance.now();
		await client.send({
			cmd: "start",
			metaData: TWO_SUM_META,
			code: TWO_SUM_CODE,
			testCase: "[2,7,11,15]\n9",
			breakpoints: [6],
		});
		const r1Stop1 = await client.recv();
		const r1HitMs = performance.now() - tRun1;
		console.log(`  Compile + hit BP (line 6): ${fmtMs(r1HitMs)}`);
		console.log(`  Stop 1: ${JSON.stringify(r1Stop1)}`);
		assert.equal(r1Stop1.event, "stopped", `Expected stopped, got ${JSON.stringify(r1Stop1)}`);
		assert.equal(r1Stop1.line, 6);
		assert.equal(r1Stop1.function, "twoSum");
		assert.equal(r1Stop1.locals.i, 0);
		assert.equal(r1Stop1.locals.target, 9);
		assert.deepEqual(r1Stop1.locals.nums, [2, 7, 11, 15]);
		assert.deepEqual(r1Stop1.locals.seen, {});
		assert.equal(r1Stop1.stdout, "checking 0:2\n");

		// Eval arithmetic + array indexing
		const tEval1 = performance.now();
		await client.send({ cmd: "eval", expr: "target - nums[i]" });
		const r1Eval1 = await client.recv();
		console.log(`  Eval 'target - nums[i]': ${JSON.stringify(r1Eval1)} (${fmtMs(performance.now() - tEval1)})`);
		assert.equal(r1Eval1.event, "evalResult");
		assert.equal(r1Eval1.result, 7);

		// stepOver: line 6 -> line 7
		let tStep = performance.now();
		await client.send({ cmd: "stepOver" });
		const r1Stop2 = await client.recv();
		stepLatencies.push(performance.now() - tStep);
		console.log(`  stepOver -> line=${r1Stop2.line} locals.need=${r1Stop2.locals.need} (${fmtMs(stepLatencies.at(-1))})`);
		assert.equal(r1Stop2.event, "stopped");
		assert.equal(r1Stop2.line, 7);
		assert.equal(r1Stop2.locals.need, 7);

		// stepOver: line 7 -> line 10
		tStep = performance.now();
		await client.send({ cmd: "stepOver" });
		const r1Stop3 = await client.recv();
		stepLatencies.push(performance.now() - tStep);
		console.log(`  stepOver -> line=${r1Stop3.line} (${fmtMs(stepLatencies.at(-1))})`);
		assert.equal(r1Stop3.event, "stopped");
		assert.equal(r1Stop3.line, 10);

		// Live setBreakpoints: move breakpoint to line 8 (`return new int[] { seen.get(need), i };`)
		await client.send({ cmd: "setBreakpoints", breakpoints: [8] });
		tStep = performance.now();
		await client.send({ cmd: "continue" });
		const r1Stop4 = await client.recv();
		stepLatencies.push(performance.now() - tStep);
		console.log(`  continue -> live BP line=${r1Stop4.line} locals=${JSON.stringify(r1Stop4.locals)} (${fmtMs(stepLatencies.at(-1))})`);
		assert.equal(r1Stop4.event, "stopped");
		assert.equal(r1Stop4.line, 8);
		assert.equal(r1Stop4.locals.i, 1);
		assert.equal(r1Stop4.locals.need, 2);
		assert.deepEqual(r1Stop4.locals.seen, { "2": 0 });
		assert.equal(r1Stop4.stdout, "checking 1:7\n"); // stdout is a delta per stopped event

		// Eval map method call
		await client.send({ cmd: "eval", expr: "seen.get(need)" });
		const r1Eval2 = await client.recv();
		console.log(`  Eval 'seen.get(need)': ${JSON.stringify(r1Eval2)}`);
		assert.equal(r1Eval2.event, "evalResult");
		assert.equal(r1Eval2.result, 0);

		// Continue to exit
		await client.send({ cmd: "continue" });
		const r1Exit = await client.recv();
		console.log(`  Exited: ${JSON.stringify(r1Exit)}`);
		assert.equal(r1Exit.event, "exited");
		assert.equal(r1Exit.error, null);
		assert.deepEqual(r1Exit.returnValue, [0, 1]);
		assert.equal(r1Exit.stdout, "checking 0:2\nchecking 1:7\n");

		// ------------------------------------------------------------------
		// Run #2: invertTree (same resident JVM! TreeNode summary + stepInto + stepOut)
		// ------------------------------------------------------------------
		console.log("\n=== Run #2: invertTree (TreeNode, same resident JVM) ===");
		const tRun2 = performance.now();
		await client.send({
			cmd: "start",
			metaData: INVERT_TREE_META,
			code: INVERT_TREE_CODE,
			testCase: "[4,2,7,1,3,6,9]",
			breakpoints: [6],
		});
		const r2Stop1 = await client.recv();
		const r2HitMs = performance.now() - tRun2;
		console.log(`  Compile + hit BP (line 6): ${fmtMs(r2HitMs)}`);
		console.log(`  Stop 1: ${JSON.stringify(r2Stop1)}`);
		assert.equal(r2Stop1.event, "stopped", `Expected stopped, got ${JSON.stringify(r2Stop1)}`);
		assert.equal(r2Stop1.line, 6);
		assert.equal(r2Stop1.function, "invertTree");
		assert.deepEqual(r2Stop1.locals.root, {
			$type: "TreeNode",
			val: 4,
			tree: [4, 2, 7, 1, 3, 6, 9],
		});

		// Eval field access on TreeNode
		await client.send({ cmd: "eval", expr: "root.left.val" });
		const r2Eval1 = await client.recv();
		console.log(`  Eval 'root.left.val': ${JSON.stringify(r2Eval1)}`);
		assert.equal(r2Eval1.event, "evalResult");
		assert.equal(r2Eval1.result, 2);

		await client.send({ cmd: "eval", expr: "root.right" });
		const r2Eval2 = await client.recv();
		console.log(`  Eval 'root.right': ${JSON.stringify(r2Eval2)}`);
		assert.equal(r2Eval2.event, "evalResult");
		assert.deepEqual(r2Eval2.result, {
			$type: "TreeNode",
			val: 7,
			tree: [7, 6, 9],
		});

		// Clear breakpoints so stepInto/stepOut test stepping cleanly
		await client.send({ cmd: "setBreakpoints", breakpoints: [] });

		// stepInto recursive invertTree(root.left) -> line 3 with root.val == 2
		tStep = performance.now();
		await client.send({ cmd: "stepInto" });
		const r2Stop2 = await client.recv();
		stepLatencies.push(performance.now() - tStep);
		console.log(`  stepInto -> line=${r2Stop2.line} root.val=${r2Stop2.locals.root.val} (${fmtMs(stepLatencies.at(-1))})`);
		assert.equal(r2Stop2.event, "stopped");
		assert.equal(r2Stop2.line, 3);
		assert.equal(r2Stop2.locals.root.val, 2);

		// stepOver inside invertTree(2) -> line 6
		tStep = performance.now();
		await client.send({ cmd: "stepOver" });
		const r2Stop3 = await client.recv();
		stepLatencies.push(performance.now() - tStep);
		console.log(`  stepOver -> line=${r2Stop3.line} root.val=${r2Stop3.locals.root.val} (${fmtMs(stepLatencies.at(-1))})`);
		assert.equal(r2Stop3.event, "stopped");
		assert.equal(r2Stop3.line, 6);
		assert.equal(r2Stop3.locals.root.val, 2);

		// stepOut back to invertTree(4) -> line 7 with `left` inverted to [2,3,1]
		tStep = performance.now();
		await client.send({ cmd: "stepOut" });
		const r2Stop4 = await client.recv();
		stepLatencies.push(performance.now() - tStep);
		console.log(`  stepOut -> line=${r2Stop4.line} root.val=${r2Stop4.locals.root.val} left=${JSON.stringify(r2Stop4.locals.left)} (${fmtMs(stepLatencies.at(-1))})`);
		assert.equal(r2Stop4.event, "stopped");
		assert.equal(r2Stop4.line, 7);
		assert.equal(r2Stop4.locals.root.val, 4);
		assert.deepEqual(r2Stop4.locals.left, {
			$type: "TreeNode",
			val: 2,
			tree: [2, 3, 1],
		});

		// Continue to exit
		await client.send({ cmd: "continue" });
		const r2Exit = await client.recv();
		console.log(`  Exited: ${JSON.stringify(r2Exit)}`);
		assert.equal(r2Exit.event, "exited");
		assert.equal(r2Exit.error, null);
		assert.deepEqual(r2Exit.returnValue, [4, 7, 2, 9, 6, 3, 1]);

		// Quit daemon
		await client.send({ cmd: "quit" });
		await client.close();
		const exitStatus = await proc.ended;
		const stderrText = await stderrPromise;
		if (stderrText.trim()) {
			console.error(`[daemon stderr]\n${stderrText}`);
		}
		assert.equal(exitStatus.type, "exit", `Unexpected daemon end: ${JSON.stringify(exitStatus)}`);
		assert.equal(exitStatus.code, 0, `Daemon exited with code ${exitStatus.code}`);

		const avgStepMs = stepLatencies.reduce((a, b) => a + b, 0) / stepLatencies.length;
		const maxStepMs = Math.max(...stepLatencies);
		console.log("\n=== SUMMARY ===");
		console.log(`  Cold JVM daemon startup (ready):      ${fmtMs(coldStartupMs)}`);
		console.log(`  Warm Run #1 (twoSum compile + BP):    ${fmtMs(r1HitMs)}`);
		console.log(`  Warm Run #2 (invertTree compile + BP):${fmtMs(r2HitMs)}`);
		console.log(`  Per-step latency (avg / max):         ${fmtMs(avgStepMs)} / ${fmtMs(maxStepMs)}`);
		console.log("ALL ASSERTIONS PASSED!");
	} finally {
		try {
			vm.kill();
		} catch {}
	}
	process.exit(0);
}

main().catch((err) => {
	console.error("BENCH FAILED:", err);
	process.exit(1);
});
