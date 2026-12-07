// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors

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
	go func() {
		runDebugLoop(rt)
		close(done)
	}()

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
		rt.cmdCh <- cmd
		if cmd.Cmd == "quit" {
			break
		}
	}
	close(rt.cmdCh)
	<-done
}
