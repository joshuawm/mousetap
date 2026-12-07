// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors

package main

import (
	"encoding/json"
	"fmt"
	"reflect"

	"github.com/traefik/yaegi/interp"
)

type rtWriter struct {
	rt *DebugRuntime
}

func (w rtWriter) Write(p []byte) (int, error) {
	w.rt.writeStdout(string(p))
	return len(p), nil
}

func runDebugLoop(rt *DebugRuntime) {
	curatedSyms := buildCuratedSymbols()
	activeRT = rt
	rt.emitFn(map[string]any{"event": "ready"})

	for {
		var cmd protoCmd
		rt.mu.Lock()
		if rt.pending != nil {
			cmd = *rt.pending
			rt.pending = nil
			rt.mu.Unlock()
		} else {
			rt.mu.Unlock()
			var ok bool
			cmd, ok = <-rt.cmdCh
			if !ok {
				return
			}
		}

		switch cmd.Cmd {
		case "start":
			runSession(rt, curatedSyms, cmd)
		case "quit":
			return
		case "eval":
			rt.emitFn(map[string]any{
				"event":  "evalResult",
				"result": nil,
				"error":  "No active debug session.",
			})
		case "setBreakpoints":
			// Ignore or store if not running.
		default:
			rt.emitFn(map[string]any{
				"event":   "error",
				"message": fmt.Sprintf("Unknown command: %s", cmd.Cmd),
			})
		}
	}
}

func runSession(rt *DebugRuntime, syms interp.Exports, req protoCmd) {
	meta, err := parseMetaData(req.MetaData)
	if err != nil {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      "",
			"error":       fmt.Sprintf("Invalid metaData: %v", err),
		})
		return
	}

	inst, err := instrumentUserCode(req.Code)
	if err != nil {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      "",
			"error":       fmt.Sprintf("SyntaxError: %v", err),
		})
		return
	}

	// Deserialize test case arguments.
	tcLines := splitTestCaseLines(req.TestCase)
	if len(tcLines) < len(meta.Params) {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      "",
			"error":       fmt.Sprintf("Expected %d test-case lines, got %d", len(meta.Params), len(tcLines)),
		})
		return
	}

	args := make([]any, len(meta.Params))
	for i, p := range meta.Params {
		var raw any
		if err := json.Unmarshal([]byte(tcLines[i]), &raw); err != nil {
			rt.emitFn(map[string]any{
				"event":       "exited",
				"returnValue": nil,
				"stdout":      "",
				"error":       fmt.Sprintf("Failed to parse param %s (%s): %v", p.Name, p.Type, err),
			})
			return
		}
		val, err := deserializeParam(raw, p.Type)
		if err != nil {
			rt.emitFn(map[string]any{
				"event":       "exited",
				"returnValue": nil,
				"stdout":      "",
				"error":       fmt.Sprintf("Failed to deserialize param %s: %v", p.Name, err),
			})
			return
		}
		args[i] = val
	}

	rt.resetSession(req.Breakpoints, inst.UserLineCount)
	defer func() {
		rt.mu.Lock()
		rt.inSession = false
		rt.mu.Unlock()
	}()

	w := rtWriter{rt: rt}
	vm := interp.New(interp.Options{
		Stdout: w,
		Stderr: w,
	})
	if err := vm.Use(syms); err != nil {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      "",
			"error":       fmt.Sprintf("Failed to load stdlib: %v", err),
		})
		return
	}

	if _, err := vm.Eval(inst.Code); err != nil {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      rt.getStdout(),
			"error":       fmt.Sprintf("CompileError: %v", err),
		})
		return
	}

	fnVal, err := vm.Eval(meta.Name)
	if err != nil || !fnVal.IsValid() || fnVal.Kind() != reflect.Func {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      rt.getStdout(),
			"error":       fmt.Sprintf("Entry function '%s' not found: %v", meta.Name, err),
		})
		return
	}

	// Build reflect.Value arguments matching the Go function signature.
	fnType := fnVal.Type()
	if fnType.NumIn() != len(args) {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      rt.getStdout(),
			"error":       fmt.Sprintf("Function %s expects %d args, got %d", meta.Name, fnType.NumIn(), len(args)),
		})
		return
	}
	callArgs := make([]reflect.Value, len(args))
	for i, a := range args {
		pt := fnType.In(i)
		if a == nil {
			callArgs[i] = reflect.Zero(pt)
			continue
		}
		rv := reflect.ValueOf(a)
		if rv.Type().AssignableTo(pt) {
			callArgs[i] = rv
		} else if rv.Type().ConvertibleTo(pt) {
			callArgs[i] = rv.Convert(pt)
		} else {
			rt.emitFn(map[string]any{
				"event":       "exited",
				"returnValue": nil,
				"stdout":      rt.getStdout(),
				"error":       fmt.Sprintf("Arg %d type mismatch: got %v, want %v", i, rv.Type(), pt),
			})
			return
		}
	}

	var retVal any
	var errStr any = nil
	aborted := false

	func() {
		defer func() {
			if r := recover(); r != nil {
				if _, isAbort := r.(abortSignal); isAbort {
					aborted = true
					return
				}
				errStr = fmt.Sprintf("Runtime panic: %v", r)
			}
		}()

		results := fnVal.Call(callArgs)
		retType := ""
		if meta.Return != nil {
			retType = meta.Return.Type
		}
		if retType == "void" || len(results) == 0 {
			if meta.Output != nil && meta.Output.ParamIndex != nil {
				idx := *meta.Output.ParamIndex
				if idx >= 0 && idx < len(args) {
					retVal = serializeReturnValue(callArgs[idx].Interface(), meta.Params[idx].Type)
				}
			}
		} else {
			retVal = serializeReturnValue(results[0].Interface(), retType)
		}
	}()

	rt.mu.Lock()
	hasPending := rt.pending != nil
	rt.mu.Unlock()

	if !aborted || !hasPending {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": retVal,
			"stdout":      rt.getStdout(),
			"error":       errStr,
		})
	}
}
