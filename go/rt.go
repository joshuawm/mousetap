// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors

package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// TreeNode matches LeetCode's Go binary tree definition.
type TreeNode struct {
	Val   int
	Left  *TreeNode
	Right *TreeNode
}

// ListNode matches LeetCode's Go linked list definition.
type ListNode struct {
	Val  int
	Next *ListNode
}

type stepMode int

const (
	modeContinue stepMode = iota
	modeStepInto
	modeStepOver
	modeStepOut
)

type abortSignal struct{}

// Protocol message structs.
type protoCmd struct {
	Cmd         string          `json:"cmd"`
	MetaData    json.RawMessage `json:"metaData,omitempty"`
	Code        string          `json:"code,omitempty"`
	TestCase    string          `json:"testCase,omitempty"`
	Breakpoints []int           `json:"breakpoints,omitempty"`
	Expr        string          `json:"expr,omitempty"`
	ReqID       any             `json:"reqId,omitempty"`
	Ref         int             `json:"ref,omitempty"`
	Start       int             `json:"start,omitempty"`
	Count       int             `json:"count,omitempty"`
}

type metaParam struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

type metaReturn struct {
	Type string `json:"type"`
}

type metaOutput struct {
	ParamIndex *int `json:"paramindex"`
}

type problemMeta struct {
	Design *designPlan `json:"design"`
	Name   string      `json:"name"`
	Params []metaParam `json:"params"`
	Return *metaReturn `json:"return"`
	Output *metaOutput `json:"output"`
}

// DebugRuntime holds the active debug session state shared with Yaegi-executed user code.
type DebugRuntime struct {
	emitFn func(ev map[string]any)
	cmdCh  chan protoCmd

	mu          sync.Mutex
	mode        stepMode
	depth       int
	targetDepth int
	breakpoints map[int]bool
	aborted     bool
	pending     *protoCmd
	stdout      bytes.Buffer
	userLines   int
	inSession   bool

	// Fast, lock-free abort flag checked by every instrumentation hook.
	abortFlag atomic.Bool
	// superseded marks a run cut short by a new "start" (its exited event
	// carries "Stopped by user"; the extension drops it by generation).
	superseded atomic.Bool
	// hookCount counts hook invocations for the step budget / time limit.
	hookCount atomic.Int64
	// deadlineNs is the wall-clock deadline (unix nanos) for the current run.
	deadlineNs atomic.Int64
	// lastYieldNs tracks the last event-loop yield (wasm only).
	lastYieldNs atomic.Int64
	// lastLine tracks the most recently executed user line for crash snapshots.
	lastLine atomic.Int64

	// Frozen crash snapshot captured at the innermost panicking user frame.
	hasCrash    bool
	crashLine   int
	crashFunc   string
	crashLocals map[string]any
}

var activeRT *DebugRuntime

func newDebugRuntime(emitFn func(ev map[string]any)) *DebugRuntime {
	return &DebugRuntime{
		emitFn:      emitFn,
		cmdCh:       make(chan protoCmd, 64),
		breakpoints: make(map[int]bool),
	}
}

func (rt *DebugRuntime) resetSession(breakpoints []int, userLines int) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.mode = modeContinue
	rt.depth = 0
	rt.targetDepth = 0
	rt.breakpoints = make(map[int]bool, len(breakpoints))
	for _, bp := range breakpoints {
		if bp >= 1 && bp <= userLines {
			rt.breakpoints[bp] = true
		}
	}
	rt.aborted = false
	rt.stdout.Reset()
	rt.userLines = userLines
	rt.inSession = true
	// Time limit for a single run: generous default, overridable via env.
	limitMs := int64(debugTimeLimitMs())
	rt.abortFlag.Store(false)
	rt.superseded.Store(false)
	rt.hookCount.Store(0)
	rt.deadlineNs.Store(time.Now().Add(time.Duration(limitMs) * time.Millisecond).UnixNano())
	rt.lastYieldNs.Store(0)
	rt.lastLine.Store(0)
	rt.hasCrash = false
	rt.crashLine = 0
	rt.crashFunc = ""
	rt.crashLocals = nil
}

func debugTimeLimitMs() int {
	if v := os.Getenv("LCDBG_TIME_LIMIT_MS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return 60000 // 60s default
}

func (rt *DebugRuntime) writeStdout(s string) {
	// The interpreter prints "N:M: panic: fn(...)" labels to its stderr stream
	// before unwinding; real Go does not print these into program stdout, so
	// drop them here (the panic itself is reported via the exited event).
	if isPanicLabel(s) {
		return
	}
	rt.mu.Lock()
	rt.stdout.WriteString(s)
	rt.mu.Unlock()
}

// isPanicLabel matches yaegi's per-frame panic lines: optional "path:" prefix,
// "N:M: panic: fn(...)", optionally followed by a newline.
func isPanicLabel(s string) bool {
	t := strings.TrimSuffix(strings.TrimSpace(s), "\n")
	if !strings.Contains(t, ": panic: ") {
		return false
	}
	idx := strings.Index(t, ": panic: ")
	head := t[:idx]
	// head ends in a numeric position segment, optionally preceded by a
	// filename: "2:16", "/solution.go:2", "src/proj/solution.go:2:14".
	lastColon := strings.LastIndexByte(head, ':')
	if lastColon < 0 {
		return false
	}
	for _, c := range head[lastColon+1:] {
		if c < '0' || c > '9' {
			return false
		}
	}
	tail := t[idx+len(": panic: "):]
	return strings.HasSuffix(tail, "(...)")
}

func (rt *DebugRuntime) getStdout() string {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.stdout.String()
}

// Exported hooks called by instrumented user code via "lcdebug/rt".

func rtEnter(fnName string) int {
	rt := activeRT
	if rt == nil {
		return 0
	}
	rt.checkAbort()
	rt.mu.Lock()
	rt.depth++
	d := rt.depth
	rt.mu.Unlock()
	return d
}

func rtExit(_ int) {
	rt := activeRT
	if rt == nil {
		return
	}
	rt.mu.Lock()
	if rt.depth > 0 {
		rt.depth--
	}
	rt.mu.Unlock()
}

// rtYield implements the periodic event-loop yield + abort + time-limit checks.
// It is invoked from loop heads every few iterations, independent of breakpoints.
// In wasm the time.Sleep parks the (single-threaded) Go runtime so pending JS
// callbacks — including "quit"/"start" commands — get delivered.
func rtYield() {
	rt := activeRT
	if rt == nil {
		return
	}
	if rt.abortFlag.Load() {
		panic(abortSignal{})
	}
	n := rt.hookCount.Add(1)
	if n%yieldInterval == 0 {
		now := time.Now().UnixNano()
		last := rt.lastYieldNs.Load()
		if last == 0 || now-last > yieldMinIntervalNs {
			if rt.lastYieldNs.CompareAndSwap(last, now) {
				// Positive duration is required: Sleep(0) does not reach the
				// wasm timer, so JS callbacks would never interleave.
				time.Sleep(50 * time.Microsecond)
			}
		}
	}
	rt.checkTimeLimit()
}

// checkAbort panics with abortSignal if the session was aborted (quit/start).
func (rt *DebugRuntime) checkAbort() {
	if rt.abortFlag.Load() {
		panic(abortSignal{})
	}
}

// checkTimeLimit enforces the per-run time limit.
func (rt *DebugRuntime) checkTimeLimit() {
	dl := rt.deadlineNs.Load()
	if dl > 0 && time.Now().UnixNano() > dl {
		panic(timeLimitExceeded{})
	}
}

type timeLimitExceeded struct{}

func (timeLimitExceeded) Error() string { return "Time limit exceeded" }

const (
	yieldInterval      = 1000                         // hook calls between yield checks
	yieldMinIntervalNs = 20 * int64(time.Millisecond) // min wall time between yields
)

func rtShouldStop(line int) bool {
	rt := activeRT
	if rt == nil {
		return false
	}
	if line > 0 {
		rt.lastLine.Store(int64(line))
	}
	if rt.abortFlag.Load() {
		return true
	}
	rt.checkTimeLimit()
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.aborted {
		return true
	}
	if rt.breakpoints[line] {
		return true
	}
	switch rt.mode {
	case modeStepInto:
		return true
	case modeStepOver:
		return rt.depth <= rt.targetDepth
	case modeStepOut:
		return rt.depth <= rt.targetDepth
	default:
		return false
	}
}

func rtRecordCrash(recovered any, fnName string, locals map[string]any) {
	rt := activeRT
	if rt == nil || recovered == nil {
		return
	}
	switch recovered.(type) {
	case abortSignal, timeLimitExceeded:
		return
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.hasCrash {
		return
	}
	rt.hasCrash = true
	rt.crashLine = int(rt.lastLine.Load())
	rt.crashFunc = fnName

	refTable := []any{nil}
	allocRef := func(v any) int {
		refTable = append(refTable, v)
		return len(refTable) - 1
	}
	summarized := make(map[string]any, len(locals))
	for k, v := range locals {
		if strings.HasPrefix(k, "__dbg") || k == "_" {
			continue
		}
		summarized[k] = summarizeLocal(v, allocRef)
	}
	rt.crashLocals = summarized
}

func rtPause(line int, fnName string, locals map[string]any) {
	rt := activeRT
	if rt == nil {
		return
	}
	if rt.abortFlag.Load() {
		panic(abortSignal{})
	}
	rt.mu.Lock()
	if rt.aborted {
		rt.mu.Unlock()
		panic(abortSignal{})
	}
	curDepth := rt.depth
	stdoutSnap := rt.stdout.String()
	rt.mu.Unlock()

	pausedAt := time.Now()
	defer func() {
		rt.deadlineNs.Add(time.Since(pausedAt).Nanoseconds())
	}()

	refTable := []any{nil}
	allocRef := func(v any) int {
		refTable = append(refTable, v)
		return len(refTable) - 1
	}

	summarized := make(map[string]any, len(locals))
	for k, v := range locals {
		if strings.HasPrefix(k, "__dbg") || k == "_" {
			continue
		}
		summarized[k] = summarizeLocal(v, allocRef)
	}

	rt.emitFn(map[string]any{
		"event":    "stopped",
		"line":     line,
		"function": fnName,
		"locals":   summarized,
		"stdout":   stdoutSnap,
	})

	// Block on command channel until resumed or aborted.
	for cmd := range rt.cmdCh {
		switch cmd.Cmd {
		case "continue":
			rt.mu.Lock()
			rt.mode = modeContinue
			rt.mu.Unlock()
			return
		case "stepOver":
			rt.mu.Lock()
			rt.mode = modeStepOver
			rt.targetDepth = curDepth
			rt.mu.Unlock()
			return
		case "stepInto":
			rt.mu.Lock()
			rt.mode = modeStepInto
			rt.mu.Unlock()
			return
		case "stepOut":
			rt.mu.Lock()
			rt.mode = modeStepOut
			rt.targetDepth = curDepth - 1
			rt.mu.Unlock()
			return
		case "setBreakpoints":
			rt.mu.Lock()
			rt.breakpoints = make(map[int]bool, len(cmd.Breakpoints))
			for _, bp := range cmd.Breakpoints {
				if bp >= 1 && bp <= rt.userLines {
					rt.breakpoints[bp] = true
				}
			}
			rt.mu.Unlock()
		case "eval":
			val, err := evalGoExpr(cmd.Expr, locals)
			if err != nil {
				rt.emitFn(map[string]any{
					"event": "evalResult",
					"error": err.Error(),
				})
			} else {
				rt.emitFn(map[string]any{
					"event":  "evalResult",
					"result": summarizeValue(val, 0, 3, 32, map[uintptr]bool{}, allocRef, 0),
				})
			}
		case "expand":
			if cmd.Ref <= 0 || cmd.Ref >= len(refTable) {
				rt.emitFn(map[string]any{
					"event": "expandResult",
					"reqId": cmd.ReqID,
					"ref":   cmd.Ref,
					"value": nil,
					"error": "Invalid or expired ref.",
				})
			} else {
				start := cmd.Start
				if start < 0 {
					start = 0
				}
				count := cmd.Count
				if count <= 0 {
					count = 32
				}
				if count > 128 {
					count = 128
				}
				rt.emitFn(map[string]any{
					"event": "expandResult",
					"reqId": cmd.ReqID,
					"ref":   cmd.Ref,
					"value": summarizeValue(refTable[cmd.Ref], 0, 2, count, map[uintptr]bool{}, allocRef, start),
				})
			}
		case "quit":
			rt.mu.Lock()
			rt.aborted = true
			rt.mu.Unlock()
			rt.abortFlag.Store(true)
			panic(abortSignal{})
		case "start", "stop":
			c := cmd
			rt.mu.Lock()
			rt.pending = &c
			rt.aborted = true
			rt.mu.Unlock()
			rt.superseded.Store(true)
			rt.abortFlag.Store(true)
			panic(abortSignal{})
		default:
			rt.emitFn(map[string]any{
				"event":   "error",
				"message": fmt.Sprintf("Unknown command while paused: %s", cmd.Cmd),
			})
		}
	}
	// Channel closed.
	panic(abortSignal{})
}

// ============================================================================
// Value Summarization (matches dbg_daemon.py protocol exactly)
// ============================================================================

func dIntVal(n int) map[string]any {
	return map[string]any{"k": "int", "v": strconv.Itoa(n)}
}

func dFloatVal(f float64) map[string]any {
	if math.IsNaN(f) {
		return map[string]any{"k": "float", "v": "NaN"}
	}
	if math.IsInf(f, 1) {
		return map[string]any{"k": "float", "v": "Inf"}
	}
	if math.IsInf(f, -1) {
		return map[string]any{"k": "float", "v": "-Inf"}
	}
	return map[string]any{"k": "float", "v": f}
}

func serializeTreeSummary(root *TreeNode, maxNodes int) []any {
	if root == nil {
		return []any{}
	}
	out := make([]any, 0, 16)
	q := []*TreeNode{root}
	seen := map[*TreeNode]bool{}
	head := 0
	count := 0
	for head < len(q) && count < maxNodes {
		cur := q[head]
		head++
		if cur == nil {
			out = append(out, nil)
		} else {
			if seen[cur] {
				out = append(out, "<cycle>")
				continue
			}
			seen[cur] = true
			out = append(out, cur.Val)
			count++
			q = append(q, cur.Left, cur.Right)
		}
	}
	for _, pending := range q[head:] {
		if pending != nil {
			panic("TreeNode result exceeds node limit")
		}
	}
	for len(out) > 0 && out[len(out)-1] == nil {
		out = out[:len(out)-1]
	}
	return out
}

func serializeListSummary(head *ListNode, maxNodes int) []any {
	out := make([]any, 0, 16)
	seen := map[*ListNode]bool{}
	cur := head
	for cur != nil {
		if len(out) >= maxNodes {
			panic("ListNode result exceeds node limit")
		}
		if seen[cur] {
			out = append(out, "<cycle>")
			break
		}
		seen[cur] = true
		out = append(out, cur.Val)
		cur = cur.Next
	}
	return out
}

func serializeTreeDVal(root *TreeNode, maxNodes int) []any {
	if root == nil {
		return []any{}
	}
	out := make([]any, 0, 16)
	q := []*TreeNode{root}
	seen := map[*TreeNode]bool{}
	head := 0
	count := 0
	for head < len(q) && count < maxNodes {
		cur := q[head]
		head++
		if cur == nil {
			out = append(out, nil)
		} else {
			if seen[cur] {
				out = append(out, map[string]any{"k": "raw", "text": "<cycle>"})
				continue
			}
			seen[cur] = true
			out = append(out, dIntVal(cur.Val))
			count++
			q = append(q, cur.Left, cur.Right)
		}
	}
	for len(out) > 0 && out[len(out)-1] == nil {
		out = out[:len(out)-1]
	}
	return out
}

func serializeListDVal(head *ListNode, maxNodes int) ([]any, int, bool) {
	out := make([]any, 0, 16)
	seen := map[*ListNode]int{}
	cur := head
	for cur != nil && len(out) < maxNodes {
		if _, ok := seen[cur]; ok {
			break
		}
		seen[cur] = len(out)
		out = append(out, dIntVal(cur.Val))
		cur = cur.Next
	}
	if idx, ok := seen[cur]; ok {
		return out, idx, false
	}
	return out, -1, cur != nil
}

func summarizeLocal(value any, allocRef func(any) int) any {
	switch value.(type) {
	case *TreeNode, *ListNode:
	default:
		reflected := reflect.ValueOf(value)
		if reflected.Kind() == reflect.Ptr && !reflected.IsNil() {
			value = reflected.Elem().Interface()
		}
	}
	return summarizeValue(value, 0, 3, 32, map[uintptr]bool{}, allocRef, 0)
}

// Go randomizes map traversal. A stopped reference must keep the same order
// for the preview, subsequent pages and repeated reads of the same page.
type mapSnapshot struct {
	name    string
	ptr     uintptr
	size    int
	iter    *reflect.MapIter
	entries [][2]any
}

func (snapshot *mapSnapshot) page(depth, maxDepth, start, count int, seen map[uintptr]bool, allocRef func(any) int) map[string]any {
	start = min(start, snapshot.size)
	end := start + min(count, snapshot.size-start)
	// Advance the same iterator only as far as requested. Capture values
	// alongside keys, since a NaN key cannot be looked up with MapIndex.
	for len(snapshot.entries) < end {
		if !snapshot.iter.Next() {
			return map[string]any{"k": "unavail", "reason": "Map changed during inspection"}
		}
		snapshot.entries = append(snapshot.entries, [2]any{snapshot.iter.Key().Interface(), snapshot.iter.Value().Interface()})
	}
	seen[snapshot.ptr] = true
	defer delete(seen, snapshot.ptr)
	entries := make([]any, 0, end-start)
	for _, pair := range snapshot.entries[start:end] {
		entries = append(entries, []any{
			summarizeValue(pair[0], depth+1, maxDepth, count, seen, allocRef, 0),
			summarizeValue(pair[1], depth+1, maxDepth, count, seen, allocRef, 0),
		})
	}
	return map[string]any{"k": "map", "t": snapshot.name, "len": snapshot.size, "entries": entries}
}

func summarizeValue(val any, depth, maxDepth, maxItems int, seen map[uintptr]bool, allocRef func(any) int, start int) any {
	if val == nil {
		return map[string]any{"k": "null", "t": "nil"}
	}

	// Fast path for TreeNode / ListNode pointers.
	if tn, ok := val.(*TreeNode); ok {
		if tn == nil {
			return map[string]any{"k": "null", "t": "*TreeNode"}
		}
		return map[string]any{
			"k":     "tree",
			"val":   dIntVal(tn.Val),
			"nodes": serializeTreeDVal(tn, 64),
		}
	}
	if ln, ok := val.(*ListNode); ok {
		if ln == nil {
			return map[string]any{"k": "null", "t": "*ListNode"}
		}
		nodes, cycleTo, truncated := serializeListDVal(ln, 64)
		res := map[string]any{
			"k":     "list",
			"val":   dIntVal(ln.Val),
			"nodes": nodes,
		}
		if cycleTo >= 0 {
			res["cycleTo"] = cycleTo
		} else if truncated {
			res["trunc"] = true
		}
		return res
	}

	switch v := val.(type) {
	case *mapSnapshot:
		return v.page(depth, maxDepth, start, maxItems, seen, allocRef)
	case bool:
		return map[string]any{"k": "bool", "v": v}
	case int:
		return map[string]any{"k": "int", "v": strconv.Itoa(v)}
	case int8:
		return map[string]any{"k": "int", "v": strconv.FormatInt(int64(v), 10), "t": "int8"}
	case int16:
		return map[string]any{"k": "int", "v": strconv.FormatInt(int64(v), 10), "t": "int16"}
	case int32:
		return map[string]any{"k": "int", "v": strconv.FormatInt(int64(v), 10), "t": "int32"}
	case int64:
		return map[string]any{"k": "int", "v": strconv.FormatInt(v, 10), "t": "int64"}
	case uint:
		return map[string]any{"k": "int", "v": strconv.FormatUint(uint64(v), 10), "t": "uint"}
	case uint8:
		return map[string]any{"k": "int", "v": strconv.FormatUint(uint64(v), 10), "t": "byte"}
	case uint16:
		return map[string]any{"k": "int", "v": strconv.FormatUint(uint64(v), 10), "t": "uint16"}
	case uint32:
		return map[string]any{"k": "int", "v": strconv.FormatUint(uint64(v), 10), "t": "uint32"}
	case uint64:
		return map[string]any{"k": "int", "v": strconv.FormatUint(v, 10), "t": "uint64"}
	case float32:
		return dFloatVal(float64(v))
	case float64:
		return dFloatVal(v)
	case string:
		if len(v) > 256 {
			return map[string]any{"k": "str", "v": v[:256], "len": len(v), "trunc": true}
		}
		return map[string]any{"k": "str", "v": v}
	case []byte:
		if v == nil {
			return map[string]any{"k": "null", "t": "[]byte"}
		}
		lim := len(v)
		if lim > 32 {
			lim = 32
		}
		return map[string]any{"k": "bytes", "v": hex.EncodeToString(v[:lim]), "len": len(v), "t": "[]byte"}
	}

	rv := reflect.ValueOf(val)
	if !rv.IsValid() {
		return map[string]any{"k": "null", "t": "nil"}
	}

	attachRef := func(m map[string]any, trunc bool) map[string]any {
		if trunc && allocRef != nil {
			m["ref"] = allocRef(val)
		}
		return m
	}

	switch rv.Kind() {
	case reflect.Pointer:
		if rv.IsNil() {
			return map[string]any{"k": "null", "t": rv.Type().String()}
		}
		ptr := rv.Pointer()
		if seen[ptr] {
			return map[string]any{"k": "raw", "text": "<cycle>"}
		}
		if depth >= maxDepth {
			return attachRef(map[string]any{"k": "ptr", "t": rv.Type().String(), "addr": fmt.Sprintf("0x%x", ptr)}, true)
		}
		seen[ptr] = true
		defer delete(seen, ptr)
		return summarizeValue(rv.Elem().Interface(), depth+1, maxDepth, maxItems, seen, allocRef, 0)

	case reflect.Slice, reflect.Array:
		tName := rv.Type().String()
		if rv.Kind() == reflect.Slice {
			if rv.IsNil() {
				return map[string]any{"k": "null", "t": tName}
			}
			ptr := rv.Pointer()
			if ptr != 0 && rv.Len() > 0 {
				if seen[ptr] {
					return map[string]any{"k": "raw", "text": "<cycle>"}
				}
				seen[ptr] = true
				defer delete(seen, ptr)
			}
		}
		n := rv.Len()
		if depth >= maxDepth {
			return attachRef(map[string]any{"k": "seq", "t": tName, "len": n, "items": []any{}}, n > 0)
		}
		if start > n {
			start = n
		}
		end := start + maxItems
		if end > n {
			end = n
		}
		items := make([]any, 0, end-start)
		for i := start; i < end; i++ {
			items = append(items, summarizeValue(rv.Index(i).Interface(), depth+1, maxDepth, maxItems, seen, allocRef, 0))
		}
		return attachRef(map[string]any{"k": "seq", "t": tName, "len": n, "items": items}, end < n)

	case reflect.Map:
		tName := rv.Type().String()
		if rv.IsNil() {
			return map[string]any{"k": "null", "t": tName}
		}
		ptr := rv.Pointer()
		if seen[ptr] {
			return map[string]any{"k": "raw", "text": "<cycle>"}
		}
		n := rv.Len()
		snapshot := &mapSnapshot{name: tName, ptr: ptr, size: n, iter: rv.MapRange()}
		if depth >= maxDepth {
			maxItems = 0
		}
		page := snapshot.page(depth, maxDepth, start, maxItems, seen, allocRef)
		if start+maxItems < n && allocRef != nil {
			page["ref"] = allocRef(snapshot)
		}
		return page

	case reflect.Struct:
		rt := rv.Type()
		tName := rt.Name()
		if tName == "" {
			tName = rt.String()
		}
		if depth >= maxDepth {
			maxItems = 0
		}
		total := 0
		fields := make([]any, 0, min(maxItems, rv.NumField()))
		for i := 0; i < rv.NumField(); i++ {
			f := rt.Field(i)
			if !f.IsExported() {
				continue
			}
			if total >= start && len(fields) < maxItems {
				child := summarizeValue(rv.Field(i).Interface(), depth+1, maxDepth, maxItems, seen, allocRef, 0)
				fields = append(fields, []any{f.Name, child})
			}
			total++
		}
		return attachRef(map[string]any{"k": "struct", "t": tName, "len": total, "fields": fields}, start+len(fields) < total)

	case reflect.Func:
		return map[string]any{"k": "fn", "name": rv.Type().String()}
	}

	s := fmt.Sprintf("%v", val)
	if len(s) > 160 {
		s = s[:160] + "..."
	}
	return map[string]any{"k": "raw", "t": rv.Type().String(), "text": s}
}

// ============================================================================
// LeetCode TestCase Deserialization & Return Serialization
// ============================================================================

func deserializeTreeNode(raw any) *TreeNode {
	arr, ok := raw.([]any)
	if !ok || len(arr) == 0 || arr[0] == nil {
		return nil
	}
	root := &TreeNode{Val: toInt(arr[0])}
	q := []*TreeNode{root}
	i := 1
	n := len(arr)
	for len(q) > 0 && i < n {
		node := q[0]
		q = q[1:]
		if i < n && arr[i] != nil {
			node.Left = &TreeNode{Val: toInt(arr[i])}
			q = append(q, node.Left)
		}
		i++
		if i < n && arr[i] != nil {
			node.Right = &TreeNode{Val: toInt(arr[i])}
			q = append(q, node.Right)
		}
		i++
	}
	return root
}

func deserializeListNode(raw any) *ListNode {
	arr, ok := raw.([]any)
	if !ok || len(arr) == 0 {
		return nil
	}
	dummy := &ListNode{}
	cur := dummy
	for _, x := range arr {
		cur.Next = &ListNode{Val: toInt(x)}
		cur = cur.Next
	}
	return dummy.Next
}

func toInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case int:
		return x
	case int64:
		return int(x)
	case json.Number:
		n, _ := x.Int64()
		return int(n)
	}
	return 0
}

func toFloat64(v any) float64 {
	switch x := v.(type) {
	case json.Number:
		number, _ := x.Float64()
		return number
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	}
	return 0
}

func toByte(v any) byte {
	if s, ok := v.(string); ok && len(s) > 0 {
		return s[0]
	}
	return byte(toInt(v))
}

func decodeParam(input, typeName string) (any, error) {
	decoder := json.NewDecoder(strings.NewReader(input))
	decoder.UseNumber()
	var raw any
	if err := decoder.Decode(&raw); err != nil {
		return nil, err
	}
	if strings.TrimSpace(input[decoder.InputOffset():]) != "" {
		return nil, fmt.Errorf("unexpected data after %s argument", typeName)
	}
	return deserializeParam(raw, typeName)
}

func toLong(value any) (int64, error) {
	number, ok := value.(json.Number)
	if !ok {
		return 0, fmt.Errorf("expected a long, got %T", value)
	}
	return number.Int64()
}

func deserializeParam(raw any, typeName string) (any, error) {
	t := strings.TrimSpace(typeName)
	switch t {
	case "integer":
		return toInt(raw), nil
	case "long":
		return toLong(raw)
	case "double":
		return toFloat64(raw), nil
	case "boolean":
		b, _ := raw.(bool)
		return b, nil
	case "string":
		s, _ := raw.(string)
		return s, nil
	case "character":
		return toByte(raw), nil
	case "TreeNode":
		return deserializeTreeNode(raw), nil
	case "ListNode":
		return deserializeListNode(raw), nil
	case "integer[]", "list<integer>":
		arr, _ := raw.([]any)
		out := make([]int, len(arr))
		for i, x := range arr {
			out[i] = toInt(x)
		}
		return out, nil
	case "long[]", "list<long>":
		arr, _ := raw.([]any)
		out := make([]int64, len(arr))
		for index, item := range arr {
			number, err := toLong(item)
			if err != nil {
				return nil, fmt.Errorf("%s[%d]: %w", typeName, index, err)
			}
			out[index] = number
		}
		return out, nil
	case "double[]", "list<double>":
		arr, _ := raw.([]any)
		out := make([]float64, len(arr))
		for i, x := range arr {
			out[i] = toFloat64(x)
		}
		return out, nil
	case "boolean[]", "list<boolean>":
		arr, _ := raw.([]any)
		out := make([]bool, len(arr))
		for i, x := range arr {
			out[i], _ = x.(bool)
		}
		return out, nil
	case "string[]", "list<string>":
		arr, _ := raw.([]any)
		out := make([]string, len(arr))
		for i, x := range arr {
			out[i], _ = x.(string)
		}
		return out, nil
	case "character[]", "list<character>":
		arr, _ := raw.([]any)
		out := make([]byte, len(arr))
		for i, x := range arr {
			out[i] = toByte(x)
		}
		return out, nil
	case "integer[][]", "list<list<integer>>":
		arr, _ := raw.([]any)
		out := make([][]int, len(arr))
		for i, row := range arr {
			rArr, _ := row.([]any)
			rOut := make([]int, len(rArr))
			for j, x := range rArr {
				rOut[j] = toInt(x)
			}
			out[i] = rOut
		}
		return out, nil
	case "string[][]", "list<list<string>>":
		arr, _ := raw.([]any)
		out := make([][]string, len(arr))
		for i, row := range arr {
			rArr, _ := row.([]any)
			rOut := make([]string, len(rArr))
			for j, x := range rArr {
				rOut[j], _ = x.(string)
			}
			out[i] = rOut
		}
		return out, nil
	case "character[][]", "list<list<character>>":
		arr, _ := raw.([]any)
		out := make([][]byte, len(arr))
		for i, row := range arr {
			rArr, _ := row.([]any)
			rOut := make([]byte, len(rArr))
			for j, x := range rArr {
				rOut[j] = toByte(x)
			}
			out[i] = rOut
		}
		return out, nil
	case "TreeNode[]", "list<TreeNode>":
		arr, _ := raw.([]any)
		out := make([]*TreeNode, len(arr))
		for i, x := range arr {
			out[i] = deserializeTreeNode(x)
		}
		return out, nil
	case "ListNode[]", "list<ListNode>":
		arr, _ := raw.([]any)
		out := make([]*ListNode, len(arr))
		for i, x := range arr {
			out[i] = deserializeListNode(x)
		}
		return out, nil
	default:
		return raw, nil
	}
}

func serializeReturnValue(val any, typeName string) any {
	if val == nil {
		if typeName == "TreeNode" || typeName == "ListNode" {
			return []any{}
		}
		return nil
	}
	if tn, ok := val.(*TreeNode); ok {
		return serializeTreeSummary(tn, 100000)
	}
	if ln, ok := val.(*ListNode); ok {
		return serializeListSummary(ln, 100000)
	}
	if b, ok := val.(byte); ok && typeName == "character" {
		return string(b)
	}
	if bs, ok := val.([]byte); ok && (typeName == "character[]" || typeName == "list<character>") {
		out := make([]string, len(bs))
		for i, c := range bs {
			out[i] = string(c)
		}
		return out
	}
	if bss, ok := val.([][]byte); ok && (typeName == "character[][]" || typeName == "list<list<character>>") {
		out := make([][]string, len(bss))
		for i, row := range bss {
			rOut := make([]string, len(row))
			for j, c := range row {
				rOut[j] = string(c)
			}
			out[i] = rOut
		}
		return out
	}
	if tns, ok := val.([]*TreeNode); ok {
		out := make([]any, len(tns))
		for i, n := range tns {
			out[i] = serializeTreeSummary(n, 100000)
		}
		return out
	}
	if lns, ok := val.([]*ListNode); ok {
		out := make([]any, len(lns))
		for i, n := range lns {
			out[i] = serializeListSummary(n, 100000)
		}
		return out
	}
	// Ensure empty nil slices serialize as [] rather than null if LeetCode expects array.
	rv := reflect.ValueOf(val)
	if rv.Kind() == reflect.Slice && rv.IsNil() {
		return []any{}
	}
	return val
}

func parseMetaData(raw json.RawMessage) (problemMeta, error) {
	var meta problemMeta
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return meta, fmt.Errorf("missing metaData")
	}
	// Handle both JSON object and JSON-encoded string.
	if strings.HasPrefix(trimmed, "\"") {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return meta, err
		}
		if err := json.Unmarshal([]byte(s), &meta); err != nil {
			return meta, err
		}
		return meta, nil
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		return meta, err
	}
	return meta, nil
}

func splitTestCaseLines(tc string) []string {
	tc = strings.ReplaceAll(tc, "\r\n", "\n")
	tc = strings.ReplaceAll(tc, "\r", "\n")
	rawLines := strings.Split(tc, "\n")
	lines := make([]string, 0, len(rawLines))
	for _, l := range rawLines {
		t := strings.TrimSpace(l)
		if t != "" {
			lines = append(lines, t)
		}
	}
	return lines
}
