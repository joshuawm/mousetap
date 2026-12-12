#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""LeetCode Rust harness generator with user-line-preserving layout.

Layout of the generated sol_<hash>.rs (line_offset == LINE_OFFSET):

    crate attrs + `use` lines   <- LINE_OFFSET lines
    <user code>                 <- line 1 of the user's editor buffer
    <mod _lc { ... }>           <- LeetCode node structs, JSON, serializers
    <fn main()>

The user code comes first (like the C++ PCH mode): Rust items are
order-independent inside a module, so `impl Solution` may appear before
`struct Solution` and the TreeNode/ListNode definitions.  Only the
crate attributes and `use` lines must precede the user code, so the
user's lines map 1:1: file_line = user_line + LINE_OFFSET.

LeetCode Rust shapes (matching leetcode.com's Rust editor):
  - user code holds ONLY `impl Solution { pub fn two_sum(...) -> ... }`
    (LeetCode's `struct Solution;` is NOT part of the user code and is
    emitted here, after the user code);
  - TreeNode is Option<Rc<RefCell<TreeNode>>>, ListNode is
    Option<Box<ListNode>>, with LeetCode's exact struct definitions and
    `new` constructors;
  - methods take `self`-free associated functions; mutable problems take
    `&mut Vec<i32>`-style parameters (the harness parses the user's own
    signature and passes `&_arg_N` / `&mut _arg_N` accordingly);
  - `ReturnType` in metaData for `null` returns means the user's Rust
    signature decides (e.g. `Option<Rc<...>>`); the harness call adapts.

The method name is converted from LeetCode's camelCase metaData name to
Rust snake_case (twoSum -> two_sum), as LeetCode itself does.
"""

import json
import os
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

# Lines emitted before the user's line 1 (see module docstring).
CRATE_ATTRS_AND_USES = """\
#![allow(dead_code, unused_imports, unused_variables, unused_mut, unused_comparisons, non_snake_case)]
use std::cell::*;
use std::collections::*;
use std::rc::*;
"""
# Glob imports on purpose: LeetCode's Rust template puts `use std::rc::Rc;` /
# `use std::cell::RefCell;` in the user code, and explicit imports shadow globs
# without E0252 "defined multiple times".
assert CRATE_ATTRS_AND_USES.endswith("\n")
LINE_OFFSET = CRATE_ATTRS_AND_USES.count("\n")


RUNTIME_RLIB_STUB = """
extern crate _lc;
use _lc::{ListNode, TreeNode};

struct Solution;
"""


def emit_rlib_source() -> str:
    """Return standalone crate source for precompiling lib_lc.rlib."""
    idx = RUNTIME.index("mod _lc {")
    body = RUNTIME[idx + len("mod _lc {") :].rsplit("}", 1)[0]
    return "#![allow(dead_code, unused_imports, unused_variables, clippy::all)]\n" + body


def _find_harness_rlib() -> Optional[str]:
    env = (os.environ.get("LC_RUST_HARNESS_RLIB") or "").strip()
    if env == "0":
        return None
    if env and os.path.isfile(env):
        return env
    for p in ("/opt/lc-debug/rust/lib_lc.rlib", "/tmp/lib_lc.rlib"):
        if os.path.isfile(p):
            return p
    return None


RUNTIME = r"""
use _lc::{ListNode, TreeNode};

struct Solution;

mod _lc {
    use std::cell::{Ref, RefCell, RefMut};
    use std::collections::{BTreeMap, BTreeSet, BinaryHeap, HashMap, HashSet, VecDeque};
    use std::rc::Rc;

    // ---- LeetCode node definitions (exact LeetCode Rust shapes) ----

    // Definition for singly-linked list.
    #[derive(PartialEq, Eq, Clone, Debug)]
    pub struct ListNode {
        pub val: i32,
        pub next: Option<Box<ListNode>>,
    }

    impl ListNode {
        #[inline]
        pub fn new(val: i32) -> Self {
            ListNode { next: None, val }
        }
    }

    // Definition for a binary tree node.
    #[derive(Debug, PartialEq, Eq)]
    pub struct TreeNode {
        pub val: i32,
        pub left: Option<Rc<RefCell<TreeNode>>>,
        pub right: Option<Rc<RefCell<TreeNode>>>,
    }

    impl TreeNode {
        #[inline]
        pub fn new(val: i32) -> Self {
            TreeNode {
                val,
                left: None,
                right: None,
            }
        }
    }

    // ---- Minimal JSON value + parser (LeetCode test cases) ----

    pub enum Json {
        Null,
        Bool(bool),
        Int(i64),
        Double(f64),
        Str(String),
        Arr(Vec<Json>),
    }

    impl Json {
        pub fn as_arr(&self) -> Result<&Vec<Json>, String> {
            match self {
                Json::Arr(a) => Ok(a),
                other => Err(format!("expected JSON array, got {}", kind_of(other))),
            }
        }
    }

    pub fn kind_of(j: &Json) -> &'static str {
        match j {
            Json::Null => "null",
            Json::Bool(_) => "bool",
            Json::Int(_) => "integer",
            Json::Double(_) => "double",
            Json::Str(_) => "string",
            Json::Arr(_) => "array",
        }
    }

    struct Parser<'a> {
        chars: &'a [char],
        pos: usize,
    }

    impl<'a> Parser<'a> {
        fn skip_ws(&mut self) {
            while self.pos < self.chars.len()
                && matches!(self.chars[self.pos], ' ' | '\t' | '\r' | '\n')
            {
                self.pos += 1;
            }
        }

        fn parse(&mut self) -> Result<Json, String> {
            self.skip_ws();
            if self.pos >= self.chars.len() {
                return Err("unexpected EOF in JSON".into());
            }
            match self.chars[self.pos] {
                'n' => self.parse_lit("null", Json::Null),
                't' => self.parse_lit("true", Json::Bool(true)),
                'f' => self.parse_lit("false", Json::Bool(false)),
                '"' => self.parse_string(),
                '[' => self.parse_array(),
                c if c == '-' || c.is_ascii_digit() => self.parse_number(),
                c => Err(format!("unexpected char in JSON: {}", c)),
            }
        }

        fn parse_lit(&mut self, lit: &str, val: Json) -> Result<Json, String> {
            let lit_chars: Vec<char> = lit.chars().collect();
            if self.chars.len() - self.pos >= lit_chars.len()
                && self.chars[self.pos..self.pos + lit_chars.len()] == lit_chars[..]
            {
                self.pos += lit_chars.len();
                Ok(val)
            } else {
                Err(format!("invalid literal, expected {}", lit))
            }
        }

        fn parse_string(&mut self) -> Result<Json, String> {
            self.pos += 1; // opening quote
            let mut out = String::new();
            while self.pos < self.chars.len() {
                let c = self.chars[self.pos];
                self.pos += 1;
                if c == '"' {
                    return Ok(Json::Str(out));
                }
                if c == '\\' {
                    if self.pos >= self.chars.len() {
                        return Err("unterminated escape".into());
                    }
                    let e = self.chars[self.pos];
                    self.pos += 1;
                    match e {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\u{8}'),
                        'f' => out.push('\u{c}'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            if self.pos + 4 > self.chars.len() {
                                return Err("truncated \\u escape".into());
                            }
                            let hex: String =
                                self.chars[self.pos..self.pos + 4].iter().collect();
                            self.pos += 4;
                            let cp = u32::from_str_radix(&hex, 16)
                                .map_err(|_| "invalid \\u escape".to_string())?;
                            out.push(char::from_u32(cp).unwrap_or('\u{fffd}'));
                        }
                        other => out.push(other),
                    }
                } else {
                    out.push(c);
                }
            }
            Err("unterminated string".into())
        }

        fn parse_number(&mut self) -> Result<Json, String> {
            let start = self.pos;
            if self.chars[self.pos] == '-' {
                self.pos += 1;
            }
            let mut is_float = false;
            while self.pos < self.chars.len() {
                let c = self.chars[self.pos];
                if c.is_ascii_digit() {
                    self.pos += 1;
                } else if c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-' {
                    is_float = true;
                    self.pos += 1;
                } else {
                    break;
                }
            }
            let tok: String = self.chars[start..self.pos].iter().collect();
            if is_float {
                tok.parse::<f64>()
                    .map(Json::Double)
                    .map_err(|e| format!("invalid number {}: {}", tok, e))
            } else {
                match tok.parse::<i64>() {
                    Ok(i) => Ok(Json::Int(i)),
                    Err(_) => tok
                        .parse::<f64>()
                        .map(Json::Double)
                        .map_err(|e| format!("invalid number {}: {}", tok, e)),
                }
            }
        }

        fn parse_array(&mut self) -> Result<Json, String> {
            self.pos += 1; // '['
            self.skip_ws();
            let mut arr = Vec::new();
            if self.pos < self.chars.len() && self.chars[self.pos] == ']' {
                self.pos += 1;
                return Ok(Json::Arr(arr));
            }
            loop {
                arr.push(self.parse()?);
                self.skip_ws();
                if self.pos >= self.chars.len() {
                    return Err("unterminated array".into());
                }
                match self.chars[self.pos] {
                    ',' => {
                        self.pos += 1;
                    }
                    ']' => {
                        self.pos += 1;
                        return Ok(Json::Arr(arr));
                    }
                    c => return Err(format!("expected ',' or ']' in array, got {}", c)),
                }
            }
        }
    }

    pub fn parse_json(s: &str) -> Result<Json, String> {
        let chars: Vec<char> = s.chars().collect();
        let mut p = Parser { chars: &chars, pos: 0 };
        p.parse()
    }

    /// Deserialize one testCase line into a typed argument.
    pub fn deser<T: FromJson>(line: &str) -> Result<T, String> {
        let j = parse_json(line)?;
        T::from_json(&j)
    }

    // ---- Deserialization: Json -> LeetCode argument types ----

    pub trait FromJson: Sized {
        fn from_json(j: &Json) -> Result<Self, String>;
    }

    impl FromJson for i32 {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Int(i) => Ok(*i as i32),
                Json::Double(d) => Ok(*d as i32),
                other => Err(format!("expected integer, got {}", kind_of(other))),
            }
        }
    }

    impl FromJson for i64 {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Int(i) => Ok(*i),
                Json::Double(d) => Ok(*d as i64),
                other => Err(format!("expected long, got {}", kind_of(other))),
            }
        }
    }

    impl FromJson for f64 {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Int(i) => Ok(*i as f64),
                Json::Double(d) => Ok(*d),
                other => Err(format!("expected double, got {}", kind_of(other))),
            }
        }
    }

    impl FromJson for bool {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Bool(b) => Ok(*b),
                other => Err(format!("expected boolean, got {}", kind_of(other))),
            }
        }
    }

    impl FromJson for char {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Str(s) => {
                    s.chars().next().ok_or_else(|| "empty character".to_string())
                }
                other => Err(format!("expected character string, got {}", kind_of(other))),
            }
        }
    }

    impl FromJson for String {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Str(s) => Ok(s.clone()),
                other => Err(format!("expected string, got {}", kind_of(other))),
            }
        }
    }

    impl<T: FromJson> FromJson for Vec<T> {
        fn from_json(j: &Json) -> Result<Self, String> {
            let arr = j.as_arr()?;
            let mut out = Vec::with_capacity(arr.len());
            for el in arr {
                out.push(T::from_json(el)?);
            }
            Ok(out)
        }
    }

    impl FromJson for Option<Rc<RefCell<TreeNode>>> {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Null => Ok(None),
                other => Ok(Some(Rc::new(RefCell::new(TreeNode::from_json(other)?)))),
            }
        }
    }

    impl FromJson for TreeNode {
        fn from_json(j: &Json) -> Result<Self, String> {
            // Level-order array with null holes -> TreeNode value (the root).
            let arr = j.as_arr()?;
            if arr.is_empty() || matches!(arr[0], Json::Null) {
                return Err("tree root is null".into());
            }
            let root = Rc::new(RefCell::new(TreeNode {
                val: i32::from_json(&arr[0])?,
                left: None,
                right: None,
            }));
            let mut queue: Vec<Rc<RefCell<TreeNode>>> = vec![Rc::clone(&root)];
            let mut i = 1usize;
            while !queue.is_empty() && i < arr.len() {
                let node = Rc::clone(&queue.remove(0));
                let mut n = node.borrow_mut();
                if i < arr.len() {
                    if !matches!(arr[i], Json::Null) {
                        let child = Rc::new(RefCell::new(TreeNode {
                            val: i32::from_json(&arr[i])?,
                            left: None,
                            right: None,
                        }));
                        n.left = Some(Rc::clone(&child));
                        queue.push(child);
                    }
                    i += 1;
                }
                if i < arr.len() {
                    if !matches!(arr[i], Json::Null) {
                        let child = Rc::new(RefCell::new(TreeNode {
                            val: i32::from_json(&arr[i])?,
                            left: None,
                            right: None,
                        }));
                        n.right = Some(Rc::clone(&child));
                        queue.push(child);
                    }
                    i += 1;
                }
            }
            match Rc::try_unwrap(root) {
                Ok(cell) => Ok(cell.into_inner()),
                Err(_) => Err("tree root has extra references".into()),
            }
        }
    }

    impl FromJson for Option<Box<ListNode>> {
        fn from_json(j: &Json) -> Result<Self, String> {
            match j {
                Json::Null => Ok(None),
                other => Ok(Some(Box::new(ListNode::from_json(other)?))),
            }
        }
    }

    impl FromJson for ListNode {
        fn from_json(j: &Json) -> Result<Self, String> {
            // Level array -> chain built back-to-front, then unwrap the Box.
            let arr = j.as_arr()?;
            let mut head: Option<Box<ListNode>> = None;
            for el in arr.iter().rev() {
                let v = i32::from_json(el)?;
                head = Some(Box::new(ListNode {
                    val: v,
                    next: head.take(),
                }));
            }
            match head {
                Some(b) => Ok(*b),
                None => Err("empty list array".into()),
            }
        }
    }

    // ---- Serialization: return values -> JSON text ----

    pub trait ToJson {
        fn to_json(&self) -> String;
    }

    pub fn escape_json_str(s: &str) -> String {
        let mut out = String::with_capacity(s.len() + 2);
        out.push('"');
        for c in s.chars() {
            match c {
                '"' => out.push_str("\\\""),
                '\\' => out.push_str("\\\\"),
                '\u{8}' => out.push_str("\\b"),
                '\u{c}' => out.push_str("\\f"),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                c if (c as u32) < 0x20 => {
                    out.push_str(&format!("\\u{:04x}", c as u32));
                }
                c => out.push(c),
            }
        }
        out.push('"');
        out
    }

    impl ToJson for i32 {
        fn to_json(&self) -> String {
            self.to_string()
        }
    }

    impl ToJson for i64 {
        fn to_json(&self) -> String {
            self.to_string()
        }
    }

    impl ToJson for bool {
        fn to_json(&self) -> String {
            if *self {
                "true".into()
            } else {
                "false".into()
            }
        }
    }

    impl ToJson for char {
        fn to_json(&self) -> String {
            escape_json_str(&self.to_string())
        }
    }

    impl ToJson for String {
        fn to_json(&self) -> String {
            escape_json_str(self)
        }
    }

    impl ToJson for f64 {
        fn to_json(&self) -> String {
            // NaN and +-Inf are not representable in JSON -> null (matches
            // LeetCode's own encoder and the C++ harness).
            if self.is_nan() || self.is_infinite() {
                return "null".into();
            }
            // Rust's Display for f64 is the shortest round-trip decimal form.
            format!("{}", self)
        }
    }

    impl<T: ToJson> ToJson for Vec<T> {
        fn to_json(&self) -> String {
            let mut out = String::from("[");
            for (i, el) in self.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&el.to_json());
            }
            out.push(']');
            out
        }
    }

    impl<T: ToJson> ToJson for Option<T> {
        fn to_json(&self) -> String {
            match self {
                None => "null".into(),
                Some(v) => v.to_json(),
            }
        }
    }

    // LeetCode serializes a returned tree as its level-order array with
    // trailing nulls trimmed, with a cycle guard (same contract as the C++
    // harness: max 1000 nodes, "<cycle>" markers).
    pub fn ser_tree(root: &Option<Rc<RefCell<TreeNode>>>) -> String {
        let root_rc = match root {
            None => return "[]".into(),
            Some(r) => r,
        };
        let mut items: Vec<String> = Vec::new();
        let mut queue: Vec<Option<Rc<RefCell<TreeNode>>>> = vec![Some(Rc::clone(root_rc))];
        let mut seen: HashSet<usize> = HashSet::new();
        let mut count = 0usize;
        while !queue.is_empty() && count < 1000 {
            let cur = queue.remove(0);
            match cur {
                None => items.push("null".into()),
                Some(rc) => {
                    let addr = Rc::as_ptr(&rc) as *const u8 as usize;
                    if seen.contains(&addr) {
                        items.push("\"<cycle>\"".into());
                        continue;
                    }
                    seen.insert(addr);
                    let node = rc.borrow();
                    items.push(node.val.to_string());
                    count += 1;
                    queue.push(node.left.clone());
                    queue.push(node.right.clone());
                }
            }
        }
        while items.last().map(|s| s == "null").unwrap_or(false) {
            items.pop();
        }
        format!("[{}]", items.join(","))
    }

    impl ToJson for TreeNode {
        fn to_json(&self) -> String {
            ser_tree(&Some(Rc::new(RefCell::new(TreeNode {
                val: self.val,
                left: self.left.clone(),
                right: self.right.clone(),
            }))))
        }
    }

    pub fn ser_list(head: &Option<Box<ListNode>>) -> String {
        let mut out = String::from("[");
        let mut seen: HashSet<usize> = HashSet::new();
        let mut cur = head.as_deref();
        let mut count = 0usize;
        let mut first = true;
        while let Some(node) = cur {
            let addr = node as *const ListNode as usize;
            if seen.contains(&addr) {
                if !first {
                    out.push(',');
                }
                out.push_str("\"<cycle>\"");
                break;
            }
            if count >= 1000 {
                if !first {
                    out.push(',');
                }
                out.push_str("\"<cycle>\"");
                break;
            }
            seen.insert(addr);
            if !first {
                out.push(',');
            }
            out.push_str(&node.val.to_string());
            first = false;
            count += 1;
            cur = node.next.as_deref();
        }
        out.push(']');
        out
    }

    impl ToJson for ListNode {
        fn to_json(&self) -> String {
            ser_list(&Some(Box::new(ListNode {
                val: self.val,
                next: self.next.clone(),
            })))
        }
    }

    // ---- I/O plumbing (same contract as the C++ harness) ----

    pub fn redirect_stdout_from_env() {
        if let Ok(path) = std::env::var("LC_STDOUT_FILE") {
            if !path.is_empty() {
                if let Ok(f) = std::fs::OpenOptions::new()
                    .create(true)
                    .truncate(true)
                    .write(true)
                    .open(&path)
                {
                    use std::os::unix::io::AsRawFd;
                    extern "C" {
                        fn dup2(oldfd: i32, newfd: i32) -> i32;
                    }
                    unsafe {
                        dup2(f.as_raw_fd(), 1);
                    }
                    std::mem::forget(f);
                }
            }
        }
    }

    pub fn load_lines(defaults: &[&str]) -> Vec<String> {
        if let Ok(path) = std::env::var("LC_TESTCASE_FILE") {
            if !path.is_empty() {
                if let Ok(text) = std::fs::read_to_string(&path) {
                    let mut lines = Vec::new();
                    for ln in text.lines() {
                        let t = ln.trim();
                        if !t.is_empty() {
                            lines.push(t.to_string());
                        }
                    }
                    if !lines.is_empty() {
                        return lines;
                    }
                }
            }
        }
        defaults.iter().map(|s| s.to_string()).collect()
    }

    pub fn emit_return(ret_json: &str) {
        use std::io::Write;
        let _ = std::io::stdout().flush();
        if let Ok(path) = std::env::var("LC_RET_FILE") {
            if !path.is_empty() {
                let _ = std::fs::write(&path, ret_json);
                return;
            }
        }
        println!("\n__LC_RETURN__:{}", ret_json);
        let _ = std::io::stdout().flush();
    }

    // Panic hook: print the panic location + message (the daemon remaps the
    // generated-file line to a user line) and abort so gdb observes SIGABRT
    // with the user frame still on the stack, instead of a silent exit(101).
    pub fn install_panic_hook() {
        std::panic::set_hook(Box::new(|info| {
            let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "panic".to_string()
            };
            let (file, line) = match info.location() {
                Some(l) => (l.file().to_string(), l.line()),
                None => (String::new(), 0),
            };
            eprintln!("panicked at {}:{}: {}", file, line, msg);
            if let Ok(path) = std::env::var("LC_PANIC_FILE") {
                if !path.is_empty() {
                    // Write file and line with minimal formatting: the
                    // toolchain's panic-path allocation corruption can
                    // mangle large format!() strings, but small manual
                    // assembly of the record survives.
                    let mut record = String::with_capacity(file.len() + 16);
                    record.push_str(&file);
                    record.push(':');
                    if line == 0 {
                        record.push('0');
                    } else {
                        let mut digits = Vec::with_capacity(8);
                        let mut n = line;
                        while n > 0 {
                            digits.push(b'0' + (n % 10) as u8);
                            n /= 10;
                        }
                        while let Some(d) = digits.pop() {
                            record.push(d as char);
                        }
                    }
                    record.push(':');
                    record.push_str(&msg);
                    let _ = std::fs::write(&path, record.as_bytes());
                }
            }
            // Do NOT abort here: with the panic=abort sysroot the panic
            // runtime's own unwind-abort path (rust_panic ->
            // breakpoint_if_debugging) raises a brk trap that gdb always
            // reports as a SIGTRAP stop (a raise(SIGABRT) from the hook is
            // not uniformly reported as a stop by emulated guests).  Under
            // gdb the run stops with the user frame on the stack; without
            // gdb the trap still kills the process with a nonzero status.
        }));
    }
}
"""


def lc_type_to_rust(type_name: str) -> str:
    t = type_name.strip()
    if t.endswith("[]"):
        return f"Vec<{lc_type_to_rust(t[:-2])}>"
    if t.startswith("list<") and t.endswith(">"):
        return f"Vec<{lc_type_to_rust(t[5:-1])}>"
    mapping = {
        "integer": "i32",
        "int": "i32",
        "long": "i64",
        "double": "f64",
        "float": "f64",
        "boolean": "bool",
        "bool": "bool",
        "character": "char",
        "char": "char",
        "string": "String",
        "ListNode": "Option<Box<ListNode>>",
        "TreeNode": "Option<Rc<RefCell<TreeNode>>>",
    }
    if t in mapping:
        return mapping[t]
    raise ValueError(f"Unsupported LeetCode Rust type: {type_name!r}")


def camel_to_snake(name: str) -> str:
    """twoSum -> two_sum, maxProfit -> max_profit, isPalindrome -> is_palindrome,
    getKthMagicNumber -> get_kth_magic_number."""
    out = []
    for i, ch in enumerate(name):
        if ch.isupper():
            prev_upper = i > 0 and name[i - 1].isupper()
            next_lower = i + 1 < len(name) and name[i + 1].islower()
            if i > 0 and (not prev_upper or next_lower):
                out.append("_")
            out.append(ch.lower())
        else:
            out.append(ch)
    return "".join(out)


_PASS_MODE_RE = re.compile(r"^(?:mut\s+)?&(?:mut\s+)?")
_TYPE_TOKEN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*"
                            r"(?:<.*>)?(?:\[\])?")


def _strip_param_prefix(param: str) -> Tuple[str, str]:
    """Return (rust_type, pass_mode) for one user-signature parameter.

    pass_mode is "value" | "ref" | "mutref".
    """
    p = param.strip()
    mutref = False
    ref = False
    while True:
        if p.startswith("&mut"):
            mutref = True
            p = p[4:].strip()
        elif p.startswith("&"):
            ref = True
            p = p[1:].strip()
        elif p.startswith("mut "):
            p = p[4:].strip()
        else:
            break
    mode = "mutref" if mutref else ("ref" if ref else "value")
    return p, mode


def _split_top_level(s: str, sep: str = ",") -> List[str]:
    parts: List[str] = []
    depth = 0
    cur: List[str] = []
    for ch in s:
        if ch in "<([":
            depth += 1
        elif ch in ">)]":
            if depth > 0:
                depth -= 1
        if ch == sep and depth == 0:
            parts.append("".join(cur))
            cur = []
        else:
            cur.append(ch)
    if cur:
        parts.append("".join(cur))
    return [p for p in (q.strip() for q in parts) if p]


def parse_user_signature(user_code: str, snake_name: str) -> Optional[List[Tuple[str, str, str]]]:
    """Find `pub fn <snake_name>(...)` (or `fn <snake_name>`) in the user code.

    Returns [(param_type, param_label, pass_mode)] where param_label is the
    user's parameter name (or a synthetic `_arg_N`), or None when the
    signature cannot be located.
    """
    m = re.search(
        rf"(?:pub\s+)?fn\s+{re.escape(snake_name)}\s*\(([^)]*)\)", user_code
    )
    if m is None:
        return None
    params_src = m.group(1).strip()
    if not params_src:
        return []
    params: List[Tuple[str, str, str]] = []
    for idx, raw in enumerate(_split_top_level(params_src)):
        label = f"_arg_{idx}"
        # Strip a leading `mut name:` or `name:` binding.
        pm = re.match(r"^(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$", raw, re.S)
        if pm is None:
            ty, mode = _strip_param_prefix(raw)
            params.append((ty, label, mode))
        else:
            ty, mode = _strip_param_prefix(pm.group(2))
            params.append((ty, pm.group(1), mode))
    return params


def _rust_string_literal(s: str) -> str:
    out = []
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


def _serialize_expr(rust_type: str, expr: str) -> str:
    """A Rust expression producing the JSON text for `expr` of type rust_type."""
    t = rust_type.strip()
    if t == "Option<Rc<RefCell<TreeNode>>>" or t == "TreeNode":
        return f"_lc::ser_tree(&{expr})"
    if t == "Option<Box<ListNode>>" or t == "ListNode":
        return f"_lc::ser_list(&{expr})"
    return f"_lc::ToJson::to_json(&{expr})"


def _design_members(code: str, name: str) -> str:
    code = re.sub(r"""//[^\n]*|/\*.*?\*/|r(#+)".*?"\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'""",
                  " ", code, flags=re.S)
    declaration = rf"\bimpl\s*(?:<[^{{]*?>\s*)?{re.escape(name)}\b[^{{]*{{"
    members = []
    for match in re.finditer(declaration, code):
        start = match.end()
        depth = 1
        for brace in re.compile(r"[{}]").finditer(code, start):
            if depth == 1:
                members.append(code[start:brace.start()])
            depth += 1 if brace[0] == "{" else -1
            if depth == 0:
                break
            start = brace.end()
    return "\n".join(members)


def _design_driver(plan, code):
    lines = ["    let mut _results = Vec::<String>::new();"]
    members = _design_members(code, plan["className"])
    signatures = {}
    for call in plan["calls"]:
        method = "new" if call["ctor"] else camel_to_snake(call["method"])
        if method not in signatures:
            params = parse_user_signature(members, method) or []
            signatures[method] = params if call["ctor"] else params[1:]
        signature = signatures[method]
        expressions = []
        for position, arg in enumerate(call["args"]):
            raw = _rust_string_literal(arg["raw"])
            if position >= len(signature) or signature[position][2] == "value":
                expressions.append(f"_lc::deser({raw})?")
                continue
            ty, _, mode = signature[position]
            if ty == "str":
                ty = "String"
            elif ty.startswith("[") and ty.endswith("]") and ";" not in ty:
                ty = f"Vec<{ty[1:-1]}>"
            mutable = "mut " if mode == "mutref" else ""
            local = f"_arg_{position}"
            lines.append(f"    let {mutable}{local} = _lc::deser::<{ty}>({raw})?;")
            expressions.append(f"&{mutable}{local}")
        args = ", ".join(expressions)
        if call["ctor"]:
            lines.append(f'    let mut _instance = {plan["className"]}::new({args});')
            lines.append('    _results.push("null".to_string());')
        else:
            lines.append(f"    let _value = _instance.{method}({args});")
            result = ('"null".to_string()' if call["returns"] == "void"
                      else _serialize_expr(call["returns"], "_value"))
            lines.append(f"    _results.push({result});")
    lines.append('    _lc::emit_return(&format!("[{}]", _results.join(",")));')
    return "\n".join(lines)


def generate_harness(
    meta_data: Any,
    user_code: str,
    test_case: Any,
) -> Dict[str, Any]:
    """Generate a Rust source file wrapping LeetCode user_code.

    Returns a dict with:
      - source: full Rust source string
      - line_offset: number of lines before user_code line 1
                     (user_line = file_line - line_offset)
      - user_line_count: number of lines in user_code
      - entry_name: snake_case Solution method name
      - error: None or a user-facing error string (unsupported problem)
    """
    if isinstance(meta_data, str):
        meta = json.loads(meta_data)
    elif isinstance(meta_data, dict):
        meta = meta_data
    else:
        raise TypeError("meta_data must be a JSON string or dict")

    normalized_code = user_code.replace("\r\n", "\n").replace("\r", "\n")
    user_lines = normalized_code.split("\n")
    if normalized_code.endswith("\n"):
        user_line_count = len(user_lines) - 1
        code_block = normalized_code
    else:
        user_line_count = len(user_lines)
        code_block = normalized_code + "\n"

    entry_name = meta.get("name", "__lc_design")
    snake_name = camel_to_snake(entry_name)
    ret_type_lc = (meta.get("return") or {}).get("type", "void")

    # Parse the user's own signature so reference/mut parameters adapt.
    sig = parse_user_signature(normalized_code, snake_name)

    arg_exprs: List[str] = []
    ret_rust_type: Optional[str] = None
    if sig is not None:
        for i, (_ty, label, mode) in enumerate(sig):
            if mode == "mutref":
                arg_exprs.append(f"&mut {label}")
            elif mode == "ref":
                arg_exprs.append(f"&{label}")
            else:
                arg_exprs.append(label)
    else:
        # Fall back to metaData types, by value.
        for idx, p in enumerate(meta.get("params", [])):
            arg_exprs.append(f"_arg_{idx}")

    # Determine the user's declared return type (if any) for serialization.
    rm = re.search(
        rf"(?:pub\s+)?fn\s+{re.escape(snake_name)}\s*\([^)]*\)\s*->\s*([^\{{\n]+)",
        normalized_code,
    )
    if rm is not None:
        ret_rust_type = rm.group(1).strip()

    # ---- main() ----
    raw_lines: List[str] = []
    if isinstance(test_case, list):
        raw_lines = [str(x).strip() for x in test_case if str(x).strip() != ""]
    elif isinstance(test_case, str):
        raw_lines = [ln.strip() for ln in test_case.splitlines() if ln.strip() != ""]
    defaults_init = ", ".join(_rust_string_literal(ln) for ln in raw_lines)

    deser_decls: List[str] = []
    if sig is not None:
        for i, (ty, label, mode) in enumerate(sig):
            mut_kw = "mut " if mode == "mutref" else ""
            deser_decls.append(
                f"    let {mut_kw}{label} = _lc::deser::<{ty}>(&_lines[{i}])?;"
            )
    else:
        for idx, p in enumerate(meta.get("params", [])):
            rust_ty = lc_type_to_rust(p.get("type", ""))
            deser_decls.append(
                f"    let _arg_{idx} = _lc::deser::<{rust_ty}>(&_lines[{idx}])?;"
            )

    call_args = ", ".join(arg_exprs)
    if ret_type_lc == "void" and meta.get("output", {}).get("paramindex") is not None:
        pidx = int(meta["output"]["paramindex"])
        label = sig[pidx][1] if sig is not None and pidx < len(sig) else f"_arg_{pidx}"
        ty = sig[pidx][0] if sig is not None and pidx < len(sig) else lc_type_to_rust(
            meta["params"][pidx].get("type", "")
        )
        ser = _serialize_expr(ty, label)
        call_block = (
            f"    Solution::{snake_name}({call_args});\n"
            f"    _lc::emit_return(&{ser});"
        )
    elif ret_type_lc == "void":
        call_block = (
            f"    Solution::{snake_name}({call_args});\n"
            f'    _lc::emit_return("null");'
        )
    else:
        if ret_rust_type:
            ser = _serialize_expr(ret_rust_type, "_res")
            call_block = (
                f"    let _res = Solution::{snake_name}({call_args});\n"
                f"    _lc::emit_return(&{ser});"
            )
        else:
            call_block = (
                f"    let _res = Solution::{snake_name}({call_args});\n"
                f"    _lc::emit_return(&_lc::ToJson::to_json(&_res));"
            )

    if "design" in meta:
        call_block = _design_driver(meta["design"], normalized_code)
    main_fn = f"""
fn main() {{
    _lc::install_panic_hook();
    _lc::redirect_stdout_from_env();
    let defaults: Vec<&str> = vec![{defaults_init}];
    let _lines = _lc::load_lines(&defaults);
    let _run = (|| -> Result<(), String> {{
{chr(10).join(deser_decls)}
{call_block}
        Ok(())
    }})();
    if let Err(e) = _run {{
        eprintln!("Harness error: {{}}", e);
        std::process::exit(3);
    }}
}}
"""

    runtime_block = RUNTIME_RLIB_STUB if _find_harness_rlib() else RUNTIME
    if meta.get("design", {}).get("className") == "Solution":
        runtime_block = runtime_block.replace("struct Solution;", "")
    source = CRATE_ATTRS_AND_USES + code_block + runtime_block + main_fn
    return {
        "source": source,
        "line_offset": LINE_OFFSET,
        "user_line_count": user_line_count,
        "entry_name": snake_name,
        "error": None,
    }


def parse_test_case_lines(test_case: Any) -> List[str]:
    if isinstance(test_case, list):
        return [str(x).strip() for x in test_case if str(x).strip() != ""]
    if isinstance(test_case, str):
        return [ln.strip() for ln in test_case.splitlines() if ln.strip() != ""]
    raise TypeError(f"Unsupported test_case type: {type(test_case).__name__}")


def main() -> None:
    if len(sys.argv) < 2:
        print(
            "Usage: harness_rust.py <input.json>  (keys: metaData, code, testCase)",
            file=sys.stderr,
        )
        sys.exit(2)
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        req = json.load(f)
    out = generate_harness(req["metaData"], req["code"], req["testCase"])
    print(json.dumps(out))


if __name__ == "__main__":
    main()
