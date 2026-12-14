// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors

package main

import (
	"errors"
	"fmt"
	"reflect"
	"strings"

	"github.com/traefik/yaegi/interp"
)

type rtWriter struct {
	rt *DebugRuntime
}

func (w rtWriter) Write(p []byte) (int, error) {
	w.rt.writeStdout(string(p))
	return len(p), nil
}

// stoppedByUserMsg is the error reported when a run is cut short by quit/start.
// Matches the convention used by the JS stepper.
const stoppedByUserMsg = "Stopped by user"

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
		case "stop":
			rt.emitFn(map[string]any{"event": "cancelled"})
		case "quit":
			return
		case "eval":
			rt.emitFn(map[string]any{
				"event":  "evalResult",
				"result": nil,
				"error":  "No active debug session.",
			})
		case "expand":
			rt.emitFn(map[string]any{
				"event": "expandResult",
				"reqId": cmd.ReqID,
				"ref":   cmd.Ref,
				"value": nil,
				"error": "No active debug session.",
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

// exitedErr builds the error field for an exited event: nil on success, or the
// mapped, user-facing error string.
func exitedErr(err error) any {
	if err == nil {
		return nil
	}
	return err.Error()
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
			"error":       err.Error(),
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
		val, err := decodeParam(tcLines[i], p.Type)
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

	// If a previous run is still executing, abort it; the old session ends with
	// a clean "Stopped by user" exited event, consistent with quit.
	if rt.abortFlag.Load() {
		rt.superseded.Store(true)
	}

	rt.resetSession(req.Breakpoints, inst.UserLineCount)
	defer func() {
		rt.mu.Lock()
		rt.inSession = false
		rt.mu.Unlock()
	}()

	entryName := meta.Name
	if meta.Design != nil {
		entryName, err = meta.Design.prepare(inst)
		if err != nil {
			rt.emitFn(map[string]any{"event": "exited", "error": err.Error(), "stdout": "", "returnValue": nil})
			return
		}
	}
	if inst.RenamedMain && entryName == "main" {
		entryName = debugEntryFuncName
	}

	vm, fnVal, runErr := compileAndLookup(rt, syms, inst, entryName)
	if runErr != nil {
		rt.emitFn(map[string]any{
			"event":       "exited",
			"returnValue": nil,
			"stdout":      rt.getStdout(),
			"error":       exitedErr(runErr),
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
	runAborted := false
	timedOut := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				switch r.(type) {
				case abortSignal:
					runAborted = true
				case timeLimitExceeded:
					timedOut = true
				default:
					errStr = userPanicMessage(r)
				}
			}
		}()

		if meta.Design != nil {
			retVal, err = meta.Design.execute(vm)
			errStr = exitedErr(err)
			return
		}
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

	runAborted = runAborted || rt.abortFlag.Load()
	if runAborted {
		// Superseded (new start) or quit: a clean, uniform user-facing error.
		// The extension drops stale events from superseded sessions by
		// generation, so the extra exited event is harmless there; native
		// consumers see exactly why the run ended.
		errStr = stoppedByUserMsg
	}
	if timedOut {
		errStr = "Time limit exceeded"
	}

	ev := map[string]any{
		"event":       "exited",
		"returnValue": retVal,
		"stdout":      rt.getStdout(),
		"error":       errStr,
	}
	if errStr != nil && !runAborted && !timedOut {
		rt.mu.Lock()
		if rt.hasCrash {
			if rt.crashLine > 0 {
				ev["line"] = rt.crashLine
			}
			if rt.crashFunc != "" {
				ev["function"] = rt.crashFunc
			}
			if rt.crashLocals != nil {
				ev["locals"] = rt.crashLocals
			}
		}
		rt.mu.Unlock()
	}
	rt.emitFn(ev)
}

// compileAndLookup evaluates the instrumented code and looks up the entry
// function, mapping interpreter errors to user-facing messages.
func compileAndLookup(rt *DebugRuntime, syms interp.Exports, inst *instrumentResult, entryName string) (*interp.Interpreter, reflect.Value, error) {
	w := rtWriter{rt: rt}
	vm := interp.New(interp.Options{
		Stdout: w,
		Stderr: w,
	})
	if err := vm.Use(syms); err != nil {
		return nil, reflect.Value{}, fmt.Errorf("Failed to load stdlib: %v", err)
	}

	if _, err := vm.Eval(inst.Code); err != nil {
		return nil, reflect.Value{}, mapCompileError(err)
	}

	fnVal, err := vm.Eval(entryName)
	if err != nil || !fnVal.IsValid() || fnVal.Kind() != reflect.Func {
		return nil, reflect.Value{}, fmt.Errorf("Entry function '%s' not found", metaNameForLookup(entryName))
	}
	return vm, fnVal, nil
}

func metaNameForLookup(entryName string) string {
	if entryName == debugEntryFuncName {
		return "main"
	}
	return entryName
}

// userParseError converts a go/parser error on the wrapped source into a
// user-facing error with original line numbers (strip the synthetic package line).
func userParseError(err error, lineOffset int) error {
	msg := err.Error()
	// Errors look like "3:5: expected ..." where 1 is our package line when
	// lineOffset == 1.
	if lineOffset == 1 {
		msg = stripOffset(msg, 1)
	} else {
		msg = strings.TrimPrefix(msg, "solution.go:")
		msg = fmt.Sprintf("%d:%s", 0, msg) // unreachable in practice
	}
	return errors.New("SyntaxError: " + msg)
}

// stripOffset rewrites all "N:M:" position prefixes in a parser error message,
// shifting line numbers back by off and dropping the filename.
func stripOffset(msg string, off int) string {
	var out []string
	for _, ln := range strings.Split(msg, "\n") {
		ln = strings.TrimPrefix(ln, "solution.go:")
		if i := strings.Index(ln, ":"); i > 0 {
			if n, err := strconvParseInt(ln[:i]); err == nil {
				u := n - off
				if u < 1 {
					u = 1
				}
				ln = fmt.Sprintf("%d:%s", u, ln[i+1:])
			}
		}
		out = append(out, ln)
	}
	return strings.Join(out, "\n")
}

func strconvParseInt(s string) (int, error) {
	n := 0
	if s == "" {
		return 0, fmt.Errorf("empty")
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0, fmt.Errorf("not a number")
		}
		n = n*10 + int(c-'0')
	}
	return n, nil
}

// mapCompileError converts a yaegi compile error into a user-facing message,
// mapping instrumented positions back to user lines.
func mapCompileError(err error) error {
	msg := err.Error()
	// Position prefix "N:M: " (yaegi trims the /solution.go prefix itself when
	// the filename matches its DefaultSourceName; with //line directives the
	// position is already in user coordinates).
	// Strip any residual filename prefixes.
	msg = strings.TrimPrefix(msg, "/solution.go:")
	msg = strings.TrimPrefix(msg, "solution.go:")
	msg = strings.ReplaceAll(msg, "\n/solution.go:", "\n")
	msg = strings.ReplaceAll(msg, "\nsolution.go:", "\n")
	// yaegi reports internal wrapper failures for interpreter types used as
	// binary interfaces; surface a friendlier message for the known cases.
	if strings.Contains(msg, "no interface wrapper found") {
		msg = strings.SplitN(msg, ": ", 2)[0] + ": interpreter cannot use this type as a binary interface value"
	}
	return errors.New("CompileError: " + msg)
}

// userPanicMessage converts a recovered interpreter panic into the message real
// Go would print, without leaking interpreter internals.
func userPanicMessage(r any) string {
	msg := ""
	switch v := r.(type) {
	case string:
		msg = v
	case error:
		msg = v.Error()
	default:
		msg = fmt.Sprintf("%v", r)
	}
	switch msg {
	case "reflect: slice index out of range", "reflect: string index out of range":
		msg = "runtime error: index out of range"
	case "reflect.Value.Slice: slice index out of bounds":
		msg = "runtime error: slice bounds out of range"
	case "assignment to entry in nil map":
		msg = "runtime error: assignment to entry in nil map"
	case "reflect: call of reflect.Value.Field on zero Value",
		"reflect: indirection through nil pointer to embedded struct",
		"reflect: call of reflect.Value.Interface on zero Value":
		msg = "runtime error: invalid memory address or nil pointer dereference"
	case "close of nil channel":
		msg = "runtime error: close of nil channel"
	}
	if strings.Contains(msg, "interface conversion") {
		// yaegi prefixes positions: "N:M: interface conversion: ..." — keep it.
		msg = strings.TrimPrefix(msg, "runtime error: ")
	}
	if strings.Contains(msg, "reflect:") || strings.Contains(msg, "reflect.Value") {
		msg = "runtime error: " + strings.TrimPrefix(msg, "reflect: ")
	}
	return "Runtime panic: " + msg
}
