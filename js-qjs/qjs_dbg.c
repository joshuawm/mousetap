// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
//
// QuickJS-ng resident debugger runtime for LeetCode JS/TS (Protocol v1).
// Compiles to both:
//   - wasm32-wasip1 (qjs_dbg.wasm) for Chrome Extension Offscreen Web Worker
//   - native ELF binary (qjs_dbg) for fast CLI regression testing

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "quickjs.h"

#define MAX_BP_LINES 8192
#define CMD_BUF_CAP  (256 * 1024)

typedef enum {
    STEP_CONTINUE = 0,
    STEP_OVER     = 1,
    STEP_INTO     = 2,
    STEP_OUT      = 3
} StepMode;

typedef struct {
    uint8_t bps[MAX_BP_LINES];
    StepMode mode;
    int step_depth;
    bool aborted;
    int step_budget;
    int step_count;
    bool has_crash;
    int crash_line;
    char crash_func[128];
    JSValue crash_locals;
} DebugState;

#ifdef __wasi__
__attribute__((import_module("env"), import_name("host_emit")))
extern void host_emit(const char *ptr, int len);

__attribute__((import_module("env"), import_name("host_wait_cmd")))
extern int host_wait_cmd(char *buf, int cap);
#else
static void host_emit(const char *ptr, int len) {
    fwrite(ptr, 1, (size_t)len, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static int host_wait_cmd(char *buf, int cap) {
    if (!fgets(buf, cap, stdin)) return -1;
    return (int)strlen(buf);
}
#endif

static char g_cmd_buf[CMD_BUF_CAP];

static void emit_js_value(JSContext *ctx, JSValueConst val) {
    JSValue json = JS_JSONStringify(ctx, val, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsString(json)) {
        size_t len = 0;
        const char *s = JS_ToCStringLen(ctx, &len, json);
        if (s) {
            host_emit(s, (int)len);
            JS_FreeCString(ctx, s);
        }
    }
    JS_FreeValue(ctx, json);
}

static void emit_error(const char *msg) {
    char buf[1024];
    int n = snprintf(buf, sizeof(buf), "{\"event\":\"exited\",\"returnValue\":null,\"stdout\":\"\",\"error\":\"%s\"}", msg);
    if (n > 0) host_emit(buf, n < (int)sizeof(buf) ? n : (int)sizeof(buf) - 1);
}

static void apply_breakpoints(JSContext *ctx, DebugState *st, JSValueConst arr) {
    memset(st->bps, 0, sizeof(st->bps));
    if (!JS_IsArray(arr)) return;
    JSValue len_v = JS_GetPropertyStr(ctx, arr, "length");
    uint32_t len = 0;
    JS_ToUint32(ctx, &len, len_v);
    JS_FreeValue(ctx, len_v);
    for (uint32_t i = 0; i < len; i++) {
        JSValue item = JS_GetPropertyUint32(ctx, arr, i);
        int32_t line = 0;
        if (JS_ToInt32(ctx, &line, item) == 0 && line > 0 && line < MAX_BP_LINES) {
            st->bps[line] = 1;
        }
        JS_FreeValue(ctx, item);
    }
}

static void call_global_and_emit(JSContext *ctx, const char *fn_name, int argc, JSValueConst *argv) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue fn = JS_GetPropertyStr(ctx, global, fn_name);
    if (JS_IsFunction(ctx, fn)) {
        JSValue res = JS_Call(ctx, fn, global, argc, argv);
        if (!JS_IsException(res) && !JS_IsUndefined(res)) {
            emit_js_value(ctx, res);
        } else if (JS_IsException(res)) {
            JSValue exc = JS_GetException(ctx);
            JS_FreeValue(ctx, exc);
        }
        JS_FreeValue(ctx, res);
    }
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, global);
}

static void on_debug_throw(JSContext *ctx, void *opaque) {
    DebugState *st = (DebugState *)opaque;
    if (st->aborted) return;
    JSValue stack = JS_DebugGetCallStack(ctx);
    if (!JS_IsArray(stack)) {
        JS_FreeValue(ctx, stack);
        return;
    }
    JSValue len_v = JS_GetPropertyStr(ctx, stack, "length");
    uint32_t len = 0;
    JS_ToUint32(ctx, &len, len_v);
    JS_FreeValue(ctx, len_v);
    for (uint32_t i = 0; i < len; i++) {
        JSValue frame = JS_GetPropertyUint32(ctx, stack, i);
        JSValue file_v = JS_GetPropertyStr(ctx, frame, "file");
        const char *file = JS_ToCString(ctx, file_v);
        bool is_user = file && strcmp(file, "lc-solution.js") == 0;
        if (file) JS_FreeCString(ctx, file);
        JS_FreeValue(ctx, file_v);
        if (is_user) {
            JSValue line_v = JS_GetPropertyStr(ctx, frame, "line");
            JSValue func_v = JS_GetPropertyStr(ctx, frame, "func");
            int32_t ln = 0;
            JS_ToInt32(ctx, &ln, line_v);
            const char *fn = JS_ToCString(ctx, func_v);
            if (st->has_crash) {
                JS_FreeValue(ctx, st->crash_locals);
            }
            st->has_crash = true;
            st->crash_line = ln;
            snprintf(st->crash_func, sizeof(st->crash_func), "%s", fn ? fn : "");
            st->crash_locals = JS_DebugGetFrameLocals(ctx, (int)i);
            if (fn) JS_FreeCString(ctx, fn);
            JS_FreeValue(ctx, line_v);
            JS_FreeValue(ctx, func_v);
            JS_FreeValue(ctx, frame);
            break;
        }
        JS_FreeValue(ctx, frame);
    }
    JS_FreeValue(ctx, stack);
}

static void emit_crash_error(JSContext *ctx, DebugState *st, JSValueConst exc) {
    if (st->has_crash) {
        JSValue argv[4] = {
            exc,
            JS_NewInt32(ctx, st->crash_line),
            JS_NewString(ctx, st->crash_func),
            st->crash_locals
        };
        call_global_and_emit(ctx, "__lcEmitError", 4, argv);
        JS_FreeValue(ctx, argv[1]);
        JS_FreeValue(ctx, argv[2]);
    } else {
        JSValue argv[1] = { exc };
        call_global_and_emit(ctx, "__lcEmitError", 1, argv);
    }
}

static int on_debug_step(JSContext *ctx, const char *filename, const char *func_name,
                         int line, int col, int depth, void *opaque) {
    DebugState *st = (DebugState *)opaque;
    if (st->aborted) return -1;
    if (st->step_budget > 0 && ++st->step_count > st->step_budget) {
        st->aborted = true;
        return -1;
    }
    if (strcmp(filename, "lc-solution.js") != 0)
        return 0;

    bool hit_bp = (line > 0 && line < MAX_BP_LINES && st->bps[line] != 0);
    bool hit_step = (st->mode == STEP_INTO) ||
                    (st->mode == STEP_OVER && depth <= st->step_depth) ||
                    (st->mode == STEP_OUT && depth < st->step_depth);
    if (!hit_bp && !hit_step)
        return 0;

    JSValue locals = JS_DebugGetFrameLocals(ctx, 0);
    JSValue stack = JS_DebugGetCallStack(ctx);
    JSValue stop_args[5] = {
        JS_NewInt32(ctx, line),
        JS_NewInt32(ctx, col),
        JS_NewString(ctx, func_name ? func_name : ""),
        stack,
        locals
    };
    call_global_and_emit(ctx, "__lcEmitStopped", 5, stop_args);
    JS_FreeValue(ctx, stop_args[0]);
    JS_FreeValue(ctx, stop_args[1]);
    JS_FreeValue(ctx, stop_args[2]);

    // Pause loop: wait synchronously for host commands while preserving full C+JS stack.
    for (;;) {
        int n = host_wait_cmd(g_cmd_buf, CMD_BUF_CAP - 1);
        if (n <= 0) {
            st->aborted = true;
            JS_FreeValue(ctx, stack);
            JS_FreeValue(ctx, locals);
            return -1;
        }
        g_cmd_buf[n] = '\0';
        JSValue cmd_obj = JS_ParseJSON(ctx, g_cmd_buf, (size_t)n, "<cmd>");
        if (JS_IsException(cmd_obj)) {
            JSValue exc = JS_GetException(ctx);
            JS_FreeValue(ctx, exc);
            continue;
        }
        JSValue cmd_v = JS_GetPropertyStr(ctx, cmd_obj, "cmd");
        const char *cmd = JS_ToCString(ctx, cmd_v);
        if (!cmd) {
            JS_FreeValue(ctx, cmd_v);
            JS_FreeValue(ctx, cmd_obj);
            continue;
        }

        if (strcmp(cmd, "continue") == 0) {
            JSValue bps = JS_GetPropertyStr(ctx, cmd_obj, "breakpoints");
            if (JS_IsArray(bps)) apply_breakpoints(ctx, st, bps);
            JS_FreeValue(ctx, bps);
            st->mode = STEP_CONTINUE;
            JS_FreeCString(ctx, cmd);
            JS_FreeValue(ctx, cmd_v);
            JS_FreeValue(ctx, cmd_obj);
            break;
        } else if (strcmp(cmd, "stepOver") == 0) {
            st->mode = STEP_OVER;
            st->step_depth = depth;
            JS_FreeCString(ctx, cmd);
            JS_FreeValue(ctx, cmd_v);
            JS_FreeValue(ctx, cmd_obj);
            break;
        } else if (strcmp(cmd, "stepInto") == 0) {
            st->mode = STEP_INTO;
            JS_FreeCString(ctx, cmd);
            JS_FreeValue(ctx, cmd_v);
            JS_FreeValue(ctx, cmd_obj);
            break;
        } else if (strcmp(cmd, "stepOut") == 0) {
            st->mode = STEP_OUT;
            st->step_depth = depth;
            JS_FreeCString(ctx, cmd);
            JS_FreeValue(ctx, cmd_v);
            JS_FreeValue(ctx, cmd_obj);
            break;
        } else if (strcmp(cmd, "setBreakpoints") == 0) {
            JSValue bps = JS_GetPropertyStr(ctx, cmd_obj, "breakpoints");
            apply_breakpoints(ctx, st, bps);
            JS_FreeValue(ctx, bps);
        } else if (strcmp(cmd, "eval") == 0) {
            JSValue expr = JS_GetPropertyStr(ctx, cmd_obj, "expr");
            JSValue req_id = JS_GetPropertyStr(ctx, cmd_obj, "reqId");
            JSValue argv[3] = { locals, expr, req_id };
            call_global_and_emit(ctx, "__lcEmitEval", 3, argv);
            JS_FreeValue(ctx, expr);
            JS_FreeValue(ctx, req_id);
        } else if (strcmp(cmd, "expand") == 0) {
            JSValue ref = JS_GetPropertyStr(ctx, cmd_obj, "ref");
            JSValue start = JS_GetPropertyStr(ctx, cmd_obj, "start");
            JSValue count = JS_GetPropertyStr(ctx, cmd_obj, "count");
            JSValue req_id = JS_GetPropertyStr(ctx, cmd_obj, "reqId");
            JSValue argv[4] = { ref, start, count, req_id };
            call_global_and_emit(ctx, "__lcEmitExpand", 4, argv);
            JS_FreeValue(ctx, ref);
            JS_FreeValue(ctx, start);
            JS_FreeValue(ctx, count);
            JS_FreeValue(ctx, req_id);
        } else if (strcmp(cmd, "stop") == 0 || strcmp(cmd, "quit") == 0) {
            st->aborted = true;
            JS_FreeCString(ctx, cmd);
            JS_FreeValue(ctx, cmd_v);
            JS_FreeValue(ctx, cmd_obj);
            JS_FreeValue(ctx, stack);
            JS_FreeValue(ctx, locals);
            return -1;
        }

        JS_FreeCString(ctx, cmd);
        JS_FreeValue(ctx, cmd_v);
        JS_FreeValue(ctx, cmd_obj);
    }

    JS_FreeValue(ctx, stack);
    JS_FreeValue(ctx, locals);
    return 0;
}

static void drain_jobs(JSRuntime *rt) {
    JSContext *ctx1 = NULL;
    int err;
    while ((err = JS_ExecutePendingJob(rt, &ctx1)) > 0) {
        // drain all microtasks / resolved promises
    }
}

static void run_start_json(const char *json, size_t json_len) {
    JSRuntime *rt = JS_NewRuntime();
    if (!rt) { emit_error("Out of memory creating JSRuntime"); return; }
    JS_SetMemoryLimit(rt, 128 * 1024 * 1024);
    JS_SetMaxStackSize(rt, 2 * 1024 * 1024);

    JSContext *ctx = JS_NewContext(rt);
    if (!ctx) { JS_FreeRuntime(rt); emit_error("Out of memory creating JSContext"); return; }

    JSValue cmd_obj = JS_ParseJSON(ctx, json, json_len, "<start>");
    if (JS_IsException(cmd_obj)) {
        JSValue exc = JS_GetException(ctx);
        JS_FreeValue(ctx, exc);
        JS_FreeContext(ctx);
        JS_FreeRuntime(rt);
        emit_error("Invalid start JSON");
        return;
    }

    DebugState st;
    memset(&st, 0, sizeof(st));
    st.mode = STEP_CONTINUE;
    st.step_budget = 5000000;
    st.crash_locals = JS_UNDEFINED;

    JSValue bps = JS_GetPropertyStr(ctx, cmd_obj, "breakpoints");
    apply_breakpoints(ctx, &st, bps);
    JS_FreeValue(ctx, bps);

    JSValue harness_v = JS_GetPropertyStr(ctx, cmd_obj, "harnessSource");
    JSValue code_v = JS_GetPropertyStr(ctx, cmd_obj, "userSource");
    size_t harness_len = 0, code_len = 0;
    const char *harness_src = JS_ToCStringLen(ctx, &harness_len, harness_v);
    const char *code_src = JS_ToCStringLen(ctx, &code_len, code_v);

    // 1. Evaluate harness + preinstalled LeetCode JS libs (without debug hook)
    if (harness_src) {
        JSValue hr = JS_Eval(ctx, harness_src, harness_len, "lc-harness.js", JS_EVAL_TYPE_GLOBAL);
        if (JS_IsException(hr)) {
            JSValue exc = JS_GetException(ctx);
            JSValue argv[1] = { exc };
            call_global_and_emit(ctx, "__lcEmitError", 1, argv);
            JS_FreeValue(ctx, exc);
            goto cleanup;
        }
        JS_FreeValue(ctx, hr);
    }

    // 2. Evaluate user code with filename "lc-solution.js" (breakpoints armed)
    JS_SetDebugHook(rt, on_debug_step, &st);
    JS_SetDebugThrowHook(rt, on_debug_throw, &st);
    if (code_src) {
        JSValue ur = JS_Eval(ctx, code_src, code_len, "lc-solution.js", JS_EVAL_TYPE_GLOBAL);
        if (JS_IsException(ur)) {
            JSValue exc = JS_GetException(ctx);
            JS_SetDebugHook(rt, NULL, NULL);
            JS_SetDebugThrowHook(rt, NULL, NULL);
            if (!st.aborted) {
                emit_crash_error(ctx, &st, exc);
            }
            JS_FreeValue(ctx, exc);
            goto cleanup;
        }
        JS_FreeValue(ctx, ur);
    }

    // 3. Invoke __lcInvokeAndFinish() which runs __lcRunSolution() and handles sync/async results
    {
        const char *inv = "__lcInvokeAndFinish()";
        JSValue rr = JS_Eval(ctx, inv, strlen(inv), "lc-runner.js", JS_EVAL_TYPE_GLOBAL);
        if (JS_IsException(rr)) {
            JSValue exc = JS_GetException(ctx);
            JS_SetDebugHook(rt, NULL, NULL);
            JS_SetDebugThrowHook(rt, NULL, NULL);
            if (!st.aborted) {
                emit_crash_error(ctx, &st, exc);
            }
            JS_FreeValue(ctx, exc);
            goto cleanup;
        } else {
            JS_FreeValue(ctx, rr);
            drain_jobs(rt);
        }
    }

    JS_SetDebugHook(rt, NULL, NULL);
    JS_SetDebugThrowHook(rt, NULL, NULL);
    if (!st.aborted) {
        if (st.has_crash) {
            JSValue argv[3] = {
                JS_NewInt32(ctx, st.crash_line),
                JS_NewString(ctx, st.crash_func),
                st.crash_locals
            };
            call_global_and_emit(ctx, "__lcFlushFinal", 3, argv);
            JS_FreeValue(ctx, argv[0]);
            JS_FreeValue(ctx, argv[1]);
        } else {
            call_global_and_emit(ctx, "__lcFlushFinal", 0, NULL);
        }
    } else {
        call_global_and_emit(ctx, "__lcEmitAborted", 0, NULL);
    }

cleanup:
    if (st.has_crash) JS_FreeValue(ctx, st.crash_locals);
    if (harness_src) JS_FreeCString(ctx, harness_src);
    if (code_src) JS_FreeCString(ctx, code_src);
    JS_FreeValue(ctx, harness_v);
    JS_FreeValue(ctx, code_v);
    JS_FreeValue(ctx, cmd_obj);
    JS_FreeContext(ctx);
    JS_FreeRuntime(rt);
}

#ifdef __wasi__
__attribute__((export_name("qjs_alloc")))
void *qjs_alloc(int size) {
    return malloc((size_t)size);
}

__attribute__((export_name("qjs_free")))
void qjs_free(void *ptr) {
    free(ptr);
}

__attribute__((export_name("qjs_run_start")))
void qjs_run_start(const char *ptr, int len) {
    run_start_json(ptr, (size_t)len);
}
#else
int main(void) {
    const char *ready = "{\"event\":\"ready\"}";
    host_emit(ready, (int)strlen(ready));
    for (;;) {
        int n = host_wait_cmd(g_cmd_buf, CMD_BUF_CAP - 1);
        if (n <= 0) break;
        g_cmd_buf[n] = '\0';
        if (strstr(g_cmd_buf, "\"quit\"")) break;
        run_start_json(g_cmd_buf, (size_t)n);
    }
    return 0;
}
#endif
