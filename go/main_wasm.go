// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors

//go:build js && wasm

package main

import (
	"encoding/json"
	"sync"
	"syscall/js"
)

func main() {
	bridge := js.Global().Get("__lcGoDbgBridge")
	onEventFn := bridge.Get("onEvent")

	emit := func(ev map[string]any) {
		b, err := json.Marshal(ev)
		if err != nil {
			return
		}
		if onEventFn.Type() == js.TypeFunction {
			onEventFn.Invoke(string(b))
		}
	}

	rt := newDebugRuntime(emit)
	done := make(chan struct{})
	var closeOnce sync.Once
	closeCmd := func() {
		closeOnce.Do(func() {
			close(rt.cmdCh)
		})
	}

	sendFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) < 1 {
			return nil
		}
		raw := args[0].String()
		var cmd protoCmd
		if err := json.Unmarshal([]byte(raw), &cmd); err != nil {
			emit(map[string]any{
				"event":   "error",
				"message": "Invalid JSON: " + err.Error(),
			})
			return nil
		}
		switch cmd.Cmd {
		case "quit", "stop", "start":
			// Abort a running session promptly; the command itself is queued
			// for the debug loop (or dropped if the queue is full — the abort
			// already happened).
			rt.abortFlag.Store(true)
		}
		select {
		case <-done:
			return nil
		case rt.cmdCh <- cmd:
		default:
			emit(map[string]any{
				"event":   "error",
				"message": "Command queue full",
			})
		}
		return nil
	})
	defer sendFn.Release()

	disposeFn := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		closeCmd()
		return nil
	})
	defer disposeFn.Release()

	bridge.Set("send", sendFn)
	bridge.Set("dispose", disposeFn)

	go func() {
		runDebugLoop(rt)
		select {
		case <-done:
		default:
			close(done)
		}
	}()

	<-done
}
