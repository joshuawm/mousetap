// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors

//go:build !js

package main

import (
	"bufio"
	"encoding/json"
	"os"
	"strings"
)

func main() {
	enc := json.NewEncoder(os.Stdout)
	emit := func(ev map[string]any) {
		_ = enc.Encode(ev)
	}

	rt := newDebugRuntime(emit)
	done := make(chan struct{})

	// Feed commands from stdin into the runtime. A separate goroutine is
	// required: while a session executes user code on the debug-loop
	// goroutine, quit/start must still be able to set the abort flag.
	go func() {
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 0, 1024*1024), 16*1024*1024)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" {
				continue
			}
			var cmd protoCmd
			if err := json.Unmarshal([]byte(line), &cmd); err != nil {
				emit(map[string]any{
					"event":   "error",
					"message": "Invalid JSON: " + err.Error(),
				})
				continue
			}
			switch cmd.Cmd {
			case "quit", "stop", "start":
				// Set the abort flag directly so a running session stops
				// promptly even though the debug loop is busy executing.
				rt.abortFlag.Store(true)
			}
			select {
			case rt.cmdCh <- cmd:
			case <-done:
				return
			}
			if cmd.Cmd == "quit" {
				return
			}
		}
		close(rt.cmdCh)
	}()

	go func() {
		runDebugLoop(rt)
		close(done)
	}()

	<-done
}
