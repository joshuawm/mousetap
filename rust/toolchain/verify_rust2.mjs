#!/usr/bin/env node
// invertTree + compile-error diagnostics through /opt/lc-debug/rustc-wasi in lang-rust.erofs
import { createKernel, openDisk, serveWasiPrograms, nodeFs } from "../../../unkernel/js/node.ts";
import fs from "node:fs";
import path from "node:path";
const EROFS = process.env.LANG_RUST_EROFS || path.resolve(import.meta.dirname, "../../assets/lang-rust.erofs");
const WORK = (process.env.RUST_BUILD_DIR || path.resolve(import.meta.dirname, "../../../rust-build")) + "/verify-work2";
fs.mkdirSync(WORK, { recursive: true });
fs.writeFileSync(path.join(WORK, "invert.rs"), `use std::cell::RefCell;
use std::rc::Rc;

#[derive(Debug)]
pub struct TreeNode {
    pub val: i32,
    pub left: Option<Rc<RefCell<TreeNode>>>,
    pub right: Option<Rc<RefCell<TreeNode>>>,
}

impl TreeNode {
    #[inline]
    pub fn new(val: i32) -> Self {
        TreeNode { val, left: None, right: None }
    }
}

struct Solution;
impl Solution {
    pub fn invert_tree(root: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        match root {
            None => None,
            Some(node) => {
                let mut n = node.borrow_mut();
                let left = n.left.take();
                let right = n.right.take();
                n.left = Self::invert_tree(right);
                n.right = Self::invert_tree(left);
                drop(n);
                Some(node)
            }
        }
    }
}

fn main() {
    let mut root = TreeNode::new(1);
    root.left = Some(Rc::new(RefCell::new(TreeNode::new(2))));
    root.right = Some(Rc::new(RefCell::new(TreeNode::new(3))));
    let wrapped = Some(Rc::new(RefCell::new(root)));
    let inv = Solution::invert_tree(wrapped);
    let r = inv.unwrap();
    let b = r.borrow();
    println!("{} {} {}", b.val, b.left.as_ref().unwrap().borrow().val, b.right.as_ref().unwrap().borrow().val);
}
`);
fs.writeFileSync(path.join(WORK, "broken.rs"), `fn main() {
    let x: i32 = "s";
    println!("{}", x);
}
`);
const t0 = performance.now();
const distro = await openDisk(EROFS, { readOnly: true });
const vm = await createKernel({ distro, mounts: { "/work": { fs: nodeFs(WORK), readOnly: false } } });
const wasi = serveWasiPrograms(vm.vsock);
async function run(cmd, label) {
	const t = performance.now();
	const res = await vm.exec("sh", ["-c", cmd], { user: "root" });
	process.stdout.write(res.stdout);
	if (res.stderr) process.stderr.write(res.stderr);
	console.log(`[${label}] exit=${res.exitCode} in ${(performance.now() - t).toFixed(0)} ms`);
	return res;
}
try {
	await run("/opt/lc-debug/rustc-wasi /work/invert.rs -o /work/invert", "invert compile+link");
	await run("/work/invert", "invert run");
	await run(
		`gdb -q -batch -nx -ex 'break invert.rs:30' -ex run -ex 'info locals' -ex 'print n' --args /work/invert`,
		"gdb invert locals",
	);
	const bad = await run("/opt/lc-debug/rustc-wasi /work/broken.rs -o /work/broken", "broken compile (expect error)");
	if (bad.exitCode === 0) console.error("UNEXPECTED: broken.rs compiled");
	else console.log("OK: broken.rs correctly failed with nonzero exit and rustc diagnostics on stderr");
} finally {
	try { wasi.close(); } catch {}
	try { await vm.stop?.(); } catch {}
}
process.exit(0);
