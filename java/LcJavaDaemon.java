// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors
//
// Resident single-JVM Java LeetCode debugger daemon (pure JDK 21 stdlib + jdk.compiler).
// Protocol: line-delimited JSON over stdin/stdout (Unified JSON Debug Protocol).
// Commands: start, continue, stepOver, stepInto, stepOut, setBreakpoints, eval, quit.
// Events:   ready, stopped, evalResult, exited, error.

import com.sun.source.tree.*;
import com.sun.source.util.*;
import java.io.*;
import java.lang.reflect.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import javax.tools.*;

public class LcJavaDaemon {
    static class AbortError extends Error {
        AbortError() {
            super(null, null, false, false);
        }
    }

    /** Thrown by Dbg.userExit when user code calls System.exit/Runtime.exit/halt. */
    static class UserExitError extends Error {
        final int exitCode;

        UserExitError(int code) {
            super(null, null, false, false);
            this.exitCode = code;
        }
    }

    /** Thrown when the configured step/time limit trips. */
    static class TimeLimitError extends Error {
        TimeLimitError() {
            super(null, null, false, false);
        }
    }

    public static class Dbg {
        static final int MODE_CONTINUE = 0;
        static final int MODE_STEP_OVER = 1;
        static final int MODE_STEP_INTO = 2;
        static final int MODE_STEP_OUT = 3;

        static int mode = MODE_CONTINUE;
        static int depth = 0;
        static int targetDepth = 0;
        static boolean[] bpLines = new boolean[0];
        static int userLineCount = 0;

        // Runaway-run protection: checked from generated hooks (cheap reads).
        static volatile boolean abort = false;
        /** Bridge to the daemon's command queue; invoked periodically while a
         * run executes so client commands (quit/start) can interrupt it even
         * under the host's cooperative threading model. */
        interface Pump { Object poll(long millis) throws InterruptedException; }
        static volatile Pump pump;
        static long stepCount = 0;
        static long maxSteps = 0;         // 0 = unlimited
        static long deadlineMillis = 0;   // 0 = unlimited

        static LcJavaDaemon daemon;

        static Throwable crashThrowable = null;
        static int crashLine = -1;
        static String crashFunc = null;
        static Map<String, Object> crashLocals = null;

        static void reset(int lineCount, List<?> breakpoints) {
            mode = MODE_CONTINUE;
            depth = 0;
            targetDepth = 0;
            userLineCount = lineCount;
            abort = "stop".equals(daemon.abortReason);
            stepCount = 0;
            crashThrowable = null;
            crashLine = -1;
            crashFunc = null;
            crashLocals = null;
            setBreakpoints(breakpoints);
        }

        static int extractUserLine(Throwable t, int fallbackLine) {
            if (t != null) {
                for (StackTraceElement ste : t.getStackTrace()) {
                    if ("Solution.java".equals(ste.getFileName())) {
                        int ln = ste.getLineNumber() - HEADER_LINES;
                        if (ln >= 1) return ln;
                    }
                }
            }
            return fallbackLine >= 1 ? fallbackLine : -1;
        }

        public static void recordCrash(Throwable t, int fallbackLine, String fn, Object... kv) {
            if (t instanceof AbortError || t instanceof TimeLimitError || t instanceof UserExitError) return;
            if (crashThrowable == t) return;
            crashThrowable = t;
            crashFunc = fn;
            crashLine = extractUserLine(t, fallbackLine);
            List<Object> refTable = new ArrayList<>();
            refTable.add(null);
            Map<String, Object> summarized = new LinkedHashMap<>();
            for (int i = 0; i + 1 < kv.length; i += 2) {
                summarized.put(String.valueOf(kv[i]), Summarizer.summarize(kv[i + 1], refTable));
            }
            crashLocals = summarized;
        }

        static void setBreakpoints(List<?> breakpoints) {
            int maxLine = Math.max(userLineCount + 1, 64);
            boolean[] arr = new boolean[maxLine + 1];
            if (breakpoints != null) {
                for (Object o : breakpoints) {
                    if (o instanceof Number) {
                        int ln = ((Number) o).intValue();
                        if (ln >= 1 && ln <= userLineCount && ln < arr.length) {
                            arr[ln] = true;
                        }
                    }
                }
            }
            bpLines = arr;
        }

        public static void enter(String fn) {
            depth++;
        }

        public static void exit() {
            depth--;
        }

        /**
         * Replacement for user calls to System.exit / Runtime.exit / halt:
         * unwinds the user run instead of killing the resident JVM.
         */
        public static void userExit(int code) {
            throw new UserExitError(code);
        }

        private static void checkLimits() {
            if (abort) {
                throw new AbortError();
            }
            stepCount++;
            if (maxSteps > 0 && stepCount > maxSteps) {
                throw new TimeLimitError();
            }
            if ((stepCount & 0xFFF) == 0 && pump != null) {
                // Blocking poll suspends this strand so the stdin reader runs
                // and its writes become visible; a queued quit/start aborts.
                try {
                    Object o = pump.poll(1);
                    if (o instanceof Map) {
                        String c = String.valueOf(((Map<?, ?>) o).get("cmd"));
                        if ("quit".equals(c) || "start".equals(c) || "stop".equals(c)) {
                            daemon.abortReason = c;
                            abort = true;
                            daemon.pendingCommand = (Map<String, Object>) o;
                            throw new AbortError();
                        }
                        // Other commands mid-run are not expected; drop them.
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            if (deadlineMillis > 0 && (stepCount & 0xFFFF) == 0
                    && System.currentTimeMillis() > deadlineMillis) {
                throw new TimeLimitError();
            }
        }

        /**
         * Cheap per-iteration guard injected after loop headers (and into empty
         * loop bodies): throws on abort or limit trip even when no statement
         * hook runs inside the loop.
         */
        public static void checkAbort(int line) {
            checkLimits();
        }

        public static boolean shouldStop(int line) {
            checkLimits();
            boolean isBp = (line >= 0 && line < bpLines.length && bpLines[line]);
            if (isBp) return true;
            switch (mode) {
                case MODE_STEP_INTO:
                    return true;
                case MODE_STEP_OVER:
                case MODE_STEP_OUT:
                    return depth <= targetDepth;
                default:
                    return false;
            }
        }

        public static void pause(int line, String funcName, Object... kv) {
            Map<String, Object> rawLocals = new LinkedHashMap<>();
            for (int i = 0; i + 1 < kv.length; i += 2) {
                rawLocals.put(String.valueOf(kv[i]), kv[i + 1]);
            }
            daemon.onPause(line, funcName, rawLocals);
        }
    }

    private static final String HEADER =
        "import java.util.*;\n" +
        "import java.io.*;\n" +
        "import java.math.*;\n" +
        "import java.util.stream.*;\n" +
        "import java.util.function.*;\n" +
        "import java.util.regex.*;\n" +
        "import javafx.util.Pair;\n";
    private static final int HEADER_LINES = 7;

    private final BufferedReader protoIn;
    private final PrintStream protoOut;
    private final PrintStream protoErr;
    private final boolean timingEnabled;
    private final JavaCompiler compiler;
    private final StandardJavaFileManager stdFileManager;
    private final Map<String, List<JavaFileObject>> jrtListCache = new HashMap<>();
    private String cachedSource;
    private String cachedNodeShape;
    private Map<String, byte[]> cachedClasses;

    private ByteArrayOutputStream stdoutCapture;
    private int stdoutSent = 0; // bytes already delivered in stopped/eval events
    private boolean daemonQuitting = false;
    private Map<String, Object> pendingCommand = null;
    // Why the current run was aborted: null | "start" | "quit". When set, the
    // aborted run stays silent (no exited event) — the client asked for it.
    private volatile String abortReason = null;

    // Queue-fed stdin reader thread state. Commands arriving while a run is
    // executing are queued here; pause() drains the queue.
    private final BlockingQueue<Map<String, Object>> cmdQueue = new LinkedBlockingQueue<>();
    private volatile Thread stdinReader;

    // Runaway-run protection: wall-clock default guards against loops that no
    // hook can interrupt under cooperative scheduling; LC_TIME_LIMIT=0 disables.
    private static final long STEP_LIMIT = parseLimit(System.getenv("LC_STEP_LIMIT"));
    private static final long TIME_LIMIT_SECONDS =
        System.getenv("LC_TIME_LIMIT") != null
            ? parseLimit(System.getenv("LC_TIME_LIMIT"))
            : 15;

    private static long parseLimit(String s) {
        if (s == null || s.isEmpty()) return 0;
        try {
            return Long.parseLong(s.trim());
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    public LcJavaDaemon(BufferedReader protoIn, PrintStream protoOut, PrintStream protoErr) {
        this.protoIn = protoIn;
        this.protoOut = protoOut;
        this.protoErr = protoErr;
        this.timingEnabled = "1".equals(System.getenv("LC_DEBUG_TIMING"));
        this.compiler = ToolProvider.getSystemJavaCompiler();
        if (this.compiler == null) {
            throw new IllegalStateException("System JavaCompiler not available (requires JDK, not JRE)");
        }
        this.stdFileManager = this.compiler.getStandardFileManager(null, null, StandardCharsets.UTF_8);
        Dbg.daemon = this;
        Dbg.pump = (ms) -> cmdQueue.poll(ms, java.util.concurrent.TimeUnit.MILLISECONDS);
    }

    private void startStdinReader() {
        Thread reader = new Thread(() -> {
            try {
                String raw;
                while ((raw = protoIn.readLine()) != null) {
                    raw = raw.trim();
                    if (raw.isEmpty()) continue;
                    Map<String, Object> msg;
                    try {
                        Object parsed = Json.parse(raw);
                        if (!(parsed instanceof Map)) {
                            emitError("Expected JSON object");
                            continue;
                        }
                        @SuppressWarnings("unchecked")
                        Map<String, Object> m = (Map<String, Object>) parsed;
                        msg = m;
                    } catch (Exception e) {
                        emitError("Invalid JSON: " + e.getMessage());
                        continue;
                    }
                    String cmd = asString(msg.get("cmd"));
                    if ("quit".equals(cmd) || "start".equals(cmd) || "stop".equals(cmd)) {
                        // Interrupt a running session (if any); keep reading.
                        // Reason first: the run may observe the flag at any point.
                        abortReason = cmd;
                        Dbg.abort = true;
                        cmdQueue.put(msg);
                        if ("quit".equals(cmd)) return;
                    } else {
                        cmdQueue.put(msg);
                    }
                }
            } catch (IOException | InterruptedException ignored) {
            } finally {
                // EOF from client: treat as quit.
                Dbg.abort = true;
                abortReason = "quit";
                try {
                    cmdQueue.put(Collections.singletonMap("cmd", "quit"));
                } catch (InterruptedException ignored) {
                }
            }
        }, "lc-stdin-reader");
        reader.setDaemon(true);
        stdinReader = reader;
        reader.start();
    }

    private void warmupCompiler() {
        if ("1".equals(System.getenv("LC_NO_WARMUP"))) return;
        try {
            String src = HEADER + "class Solution { public int f(int x) { Map<Integer,Integer> m = new HashMap<>(); m.put(x, x); return m.get(x); } }\n";
            StringBuilder diag = new StringBuilder();
            for (int i = 0; i < 2; i++) {
                diag.setLength(0);
                String inst = instrumentSource(src, diag);
                if (inst != null) {
                    compileInMemory("Solution", inst, diag);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    void emit(Map<String, Object> obj) {
        protoOut.println(Json.stringify(obj));
        protoOut.flush();
    }

    private String getCapturedStdout() {
        if (stdoutCapture == null) return "";
        System.out.flush();
        System.err.flush();
        return stdoutCapture.toString(StandardCharsets.UTF_8);
    }

    private static final int STDOUT_SNIPPET_LIMIT = 64 * 1024;
    private static final int STDOUT_TOTAL_LIMIT = 1024 * 1024;
    private static final int RETURN_VALUE_LIMIT = 64 * 1024;

    /** New stdout text since the last stopped/eval event (delta, capped). */
    private String stdoutDelta() {
        String full = getCapturedStdout();
        int sent = Math.min(stdoutSent, full.length());
        String delta = full.substring(sent);
        stdoutSent = full.length();
        return capText(delta, STDOUT_SNIPPET_LIMIT);
    }

    /** Capped full stdout for exited events. */
    private String stdoutFullCapped() {
        return capText(getCapturedStdout(), STDOUT_SNIPPET_LIMIT);
    }

    private static String capText(String text, int limit) {
        if (text.length() <= limit) return text;
        return "...[truncated, showing last " + limit + " chars]...\n"
            + text.substring(text.length() - limit);
    }

    void onPause(int line, String funcName, Map<String, Object> rawLocals) {
        // Check for an abort request that arrived while the run was executing:
        // quit/start set Dbg.abort before this pause could happen.
        if (Dbg.abort && abortReason != null) {
            throw new AbortError();
        }

        List<Object> refTable = new ArrayList<>();
        refTable.add(null);
        Map<String, Object> summarizedLocals = new LinkedHashMap<>();
        for (Map.Entry<String, Object> e : rawLocals.entrySet()) {
            summarizedLocals.put(e.getKey(), Summarizer.summarize(e.getValue(), refTable));
        }

        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("event", "stopped");
        ev.put("line", line);
        ev.put("function", funcName);
        ev.put("locals", summarizedLocals);
        ev.put("stdout", stdoutDelta());
        emit(ev);

        while (true) {
            Map<String, Object> msg;
            try {
                msg = cmdQueue.take();
            } catch (InterruptedException e) {
                daemonQuitting = true;
                throw new AbortError();
            }

            String cmd = asString(msg.get("cmd"));
            if ("continue".equals(cmd)) {
                Dbg.mode = Dbg.MODE_CONTINUE;
                return;
            } else if ("stepOver".equals(cmd)) {
                Dbg.mode = Dbg.MODE_STEP_OVER;
                Dbg.targetDepth = Dbg.depth;
                return;
            } else if ("stepInto".equals(cmd)) {
                Dbg.mode = Dbg.MODE_STEP_INTO;
                return;
            } else if ("stepOut".equals(cmd)) {
                Dbg.mode = Dbg.MODE_STEP_OUT;
                Dbg.targetDepth = Dbg.depth - 1;
                return;
            } else if ("setBreakpoints".equals(cmd)) {
                Object bps = msg.get("breakpoints");
                Dbg.setBreakpoints(bps instanceof List ? (List<?>) bps : Collections.emptyList());
            } else if ("eval".equals(cmd)) {
                String expr = asString(msg.get("expr"));
                if (expr == null) expr = "";
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("event", "evalResult");
                try {
                    Object val = ExprEval.eval(expr, rawLocals);
                    res.put("result", Summarizer.summarize(val, refTable));
                } catch (Exception e) {
                    res.put("error", e.getClass().getSimpleName() + ": " + e.getMessage());
                }
                emit(res);
            } else if ("expand".equals(cmd)) {
                Object reqId = msg.get("reqId");
                int ref = msg.get("ref") instanceof Number ? ((Number) msg.get("ref")).intValue() : -1;
                int start = msg.get("start") instanceof Number ? Math.max(0, ((Number) msg.get("start")).intValue()) : 0;
                int count = msg.get("count") instanceof Number ? Math.min(128, Math.max(1, ((Number) msg.get("count")).intValue())) : 32;
                Map<String, Object> res = new LinkedHashMap<>();
                res.put("event", "expandResult");
                if (reqId != null) res.put("reqId", reqId);
                res.put("ref", ref);
                if (ref <= 0 || ref >= refTable.size()) {
                    res.put("value", null);
                    res.put("error", "Invalid or expired ref.");
                } else {
                    res.put("value", Summarizer.summarizeSlice(refTable.get(ref), refTable, start, count));
                }
                emit(res);
            } else if ("quit".equals(cmd)) {
                daemonQuitting = true;
                throw new AbortError();
            } else if ("start".equals(cmd) || "stop".equals(cmd)) {
                pendingCommand = msg;
                throw new AbortError();
            } else {
                emitError("Unknown command while paused: " + cmd);
            }
        }
    }

    private void emitError(String message) {
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("event", "error");
        ev.put("message", message);
        emit(ev);
    }

    private void emitExited(Object returnValue, String stdout, String error) {
        emitExited(returnValue, stdout, error, null);
    }

    private void emitExited(Object returnValue, String stdout, String error, Throwable crashCause) {
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("event", "exited");
        ev.put("returnValue", returnValue);
        ev.put("stdout", stdout);
        ev.put("error", error);
        if (error != null && crashCause != null) {
            if (Dbg.crashThrowable == crashCause) {
                if (Dbg.crashLine >= 1) ev.put("line", Dbg.crashLine);
                if (Dbg.crashFunc != null && !Dbg.crashFunc.isEmpty()) ev.put("function", Dbg.crashFunc);
                if (Dbg.crashLocals != null) ev.put("locals", Dbg.crashLocals);
            } else {
                int ln = Dbg.extractUserLine(crashCause, -1);
                if (ln >= 1) ev.put("line", ln);
            }
        }
        emit(ev);
    }

    @SuppressWarnings("unchecked")
    private void runSession(Map<String, Object> req) {
        Object metaObj = req.get("metaData");
        Map<String, Object> meta;
        if (metaObj instanceof String) {
            meta = (Map<String, Object>) Json.parse((String) metaObj);
        } else if (metaObj instanceof Map) {
            meta = (Map<String, Object>) metaObj;
        } else {
            emitExited(null, "", "Missing or invalid metaData");
            return;
        }

        String code = asString(req.get("code"));
        if (code == null) {
            emitExited(null, "", "Missing code");
            return;
        }
        String testCase = asString(req.get("testCase"));
        if (testCase == null) testCase = "";
        List<?> breakpoints = req.get("breakpoints") instanceof List
            ? (List<?>) req.get("breakpoints")
            : Collections.emptyList();

        String normalized = code.replace("\r\n", "\n").replace("\r", "\n");
        int userLineCount;
        if (normalized.endsWith("\n")) {
            userLineCount = normalized.split("\n", -1).length - 1;
        } else {
            userLineCount = normalized.split("\n", -1).length;
            normalized = normalized + "\n";
        }

        Map<String, Object> plan = req.get("plan") instanceof Map
            ? (Map<String, Object>) req.get("plan")
            : null;
        String nodeShape = plan == null ? null : asString(plan.get("nodeShape"));
        Map<String, byte[]> compiledClasses = compileSolution(normalized, nodeShape);
        if (compiledClasses == null) return;
        if (Boolean.TRUE.equals(req.get("prepareOnly"))) {
            emit(Map.of("event", "prepared"));
            return;
        }
        executeSolution(meta, plan, userLineCount, breakpoints, testCase, compiledClasses);
    }

    private Map<String, byte[]> compileSolution(String normalized, String nodeShape) {
        if (normalized.equals(cachedSource) && Objects.equals(nodeShape, cachedNodeShape)) return cachedClasses;
        String fullSource = HEADER + normalized;

        // 1. Instrument user source via jdk.compiler AST parser
        long t0 = System.nanoTime();
        String instrumented;
        StringBuilder diagBuf = new StringBuilder();
        try {
            instrumented = instrumentSource(fullSource, diagBuf);
            if (instrumented == null) {
                emitExited(null, "", "CompileError: " + diagBuf.toString().trim());
                return null;
            }
        } catch (Exception e) {
            emitExited(null, "", "InstrumentError: " + e.getMessage());
            return null;
        }
        long t1 = System.nanoTime();

        if (nodeShape != null) {
            // LeetCode's Java `Node` (users only see it in a comment). Appended
            // after the instrumented user code so user line numbers are unchanged.
            String nodeSrc = PlanRunner.nodeSource(nodeShape);
            if (nodeSrc != null && !PlanRunner.declaresNode(normalized)) {
                instrumented = instrumented + "\n" + nodeSrc + "\n";
            }
        }

        // 2. Compile instrumented source in-memory
        diagBuf.setLength(0);
        Map<String, byte[]> compiledClasses = compileInMemory("Solution", instrumented, diagBuf);
        if (compiledClasses == null) {
            emitExited(null, "", "CompileError:\n" + diagBuf.toString().trim());
            return null;
        }
        long t2 = System.nanoTime();
        if (timingEnabled) {
            protoErr.printf("[timing] instrument=%.1fms compile=%.1fms%n", (t1 - t0) / 1e6, (t2 - t1) / 1e6);
            protoErr.flush();
        }

        cachedSource = normalized;
        cachedNodeShape = nodeShape;
        cachedClasses = compiledClasses;
        return compiledClasses;
    }

    @SuppressWarnings("unchecked")
    private void executeSolution(Map<String, Object> meta, Map<String, Object> plan, int userLineCount,
                                 List<?> breakpoints, String testCase, Map<String, byte[]> compiledClasses) {
        // 3. Load Solution class in fresh child ClassLoader
        InMemoryClassLoader loader = new InMemoryClassLoader(compiledClasses, LcJavaDaemon.class.getClassLoader());
        Class<?> solutionClass;
        try {
            solutionClass = loader.loadClass("Solution");
        } catch (ClassNotFoundException e) {
            solutionClass = null;
        }
        if (solutionClass == null && !(plan != null && "design".equals(plan.get("kind")))) {
            emitExited(null, "", "ClassNotFoundException: Solution");
            return;
        }

        if (plan != null) {
            runPlanSession(plan, loader, solutionClass, userLineCount, breakpoints);
            return;
        }

        // 4. Deserialize arguments & find target method
        String methodName = asString(meta.get("name"));
        List<Map<String, Object>> paramsMeta = meta.get("params") instanceof List
            ? (List<Map<String, Object>>) meta.get("params")
            : Collections.emptyList();
        Map<String, Object> returnMeta = meta.get("return") instanceof Map
            ? (Map<String, Object>) meta.get("return")
            : Collections.emptyMap();
        String returnType = asString(returnMeta.get("type"));

        Object[] args;
        Method targetMethod;
        try {
            args = Harness.deserializeArgs(paramsMeta, testCase);
            targetMethod = findMethod(solutionClass, methodName, paramsMeta);
            if (targetMethod == null) {
                emitExited(null, "", "Method not found: Solution." + methodName);
                return;
            }
            targetMethod.setAccessible(true);
            // Coerce args if method signature differs slightly (e.g. int[] vs Integer[])
            args = coerceArgs(args, targetMethod.getParameterTypes());
        } catch (Exception e) {
            emitExited(null, "", "TestCaseError: " + e.getMessage());
            return;
        }

        // 5. Execute with redirected stdout/stderr and active debugger hooks
        Dbg.reset(userLineCount, breakpoints);
                Dbg.maxSteps = STEP_LIMIT;
        Dbg.deadlineMillis = TIME_LIMIT_SECONDS > 0
            ? System.currentTimeMillis() + TIME_LIMIT_SECONDS * 1000L
            : 0;
        stdoutCapture = new ByteArrayOutputStream(STDOUT_TOTAL_LIMIT + 4096);
        stdoutSent = 0;
        PrintStream capturePs = new PrintStream(stdoutCapture, true, StandardCharsets.UTF_8);
        PrintStream oldOut = System.out;
        PrintStream oldErr = System.err;
        System.setOut(capturePs);
        System.setErr(capturePs);

        Object returnVal = null;
        String errorStr = null;
        Throwable crashCause = null;
        boolean aborted = false;
        boolean timedOut = false;

        try {
            Constructor<?> ctor = solutionClass.getDeclaredConstructor();
            ctor.setAccessible(true);
            Object instance = ctor.newInstance();
            Object rawRes = targetMethod.invoke(instance, args);
            returnVal = Harness.serializeReturn(returnType, args, rawRes);
        } catch (InvocationTargetException ite) {
            Throwable cause = ite.getCause();
            if (cause instanceof AbortError) {
                aborted = true;
            } else if (cause instanceof UserExitError) {
                errorStr = "System.exit(" + ((UserExitError) cause).exitCode + ") called";
            } else if (cause instanceof TimeLimitError) {
                timedOut = true;
            } else {
                crashCause = cause != null ? cause : ite;
                errorStr = formatThrowable(crashCause);
            }
        } catch (AbortError e) {
            aborted = true;
        } catch (UserExitError e) {
            errorStr = "System.exit(" + e.exitCode + ") called";
        } catch (TimeLimitError e) {
            timedOut = true;
        } catch (Throwable t) {
            crashCause = t;
            errorStr = formatThrowable(t);
        } finally {
            capturePs.flush();
            System.setOut(oldOut);
            System.setErr(oldErr);
            System.out.flush();
            System.err.flush();
        }

        if (aborted && (abortReason != null || pendingCommand != null)) {
            // Aborted by quit/start: no exited event (matches previous protocol).
            return;
        }
        if (timedOut) {
            emitExited(null, stdoutFullCapped(), "Time limit exceeded");
            return;
        }
        String stdoutFull = stdoutCapture.toString(StandardCharsets.UTF_8);
        if (stdoutFull.length() > STDOUT_TOTAL_LIMIT) {
            stdoutFull = capText(stdoutFull, STDOUT_SNIPPET_LIMIT);
        }
        emitExited(capReturnValue(returnVal), capText(stdoutFull, STDOUT_SNIPPET_LIMIT), errorStr, crashCause);
    }

    /** Call-plan execution (src/protocol/problem_spec.js): same stdout/limit/abort handling as the metaData path. */
    private void runPlanSession(Map<String, Object> plan, ClassLoader loader, Class<?> solutionClass,
                                int userLineCount, List<?> breakpoints) {
        PlanRunner runner;
        try {
            runner = new PlanRunner(plan, loader, solutionClass);
            runner.prepare();
        } catch (Exception e) {
            emitExited(null, "", "TestCaseError: " + e.getMessage());
            return;
        }

        Dbg.reset(userLineCount, breakpoints);
        Dbg.maxSteps = STEP_LIMIT;
        Dbg.deadlineMillis = TIME_LIMIT_SECONDS > 0
            ? System.currentTimeMillis() + TIME_LIMIT_SECONDS * 1000L
            : 0;
        stdoutCapture = new ByteArrayOutputStream(STDOUT_TOTAL_LIMIT + 4096);
        stdoutSent = 0;
        PrintStream capturePs = new PrintStream(stdoutCapture, true, StandardCharsets.UTF_8);
        PrintStream oldOut = System.out;
        PrintStream oldErr = System.err;
        System.setOut(capturePs);
        System.setErr(capturePs);

        Object returnVal = null;
        String errorStr = null;
        Throwable crashCause = null;
        boolean aborted = false;
        boolean timedOut = false;
        try {
            returnVal = runner.run();
        } catch (InvocationTargetException ite) {
            Throwable cause = ite.getCause();
            if (cause instanceof AbortError) {
                aborted = true;
            } else if (cause instanceof UserExitError) {
                errorStr = "System.exit(" + ((UserExitError) cause).exitCode + ") called";
            } else if (cause instanceof TimeLimitError) {
                timedOut = true;
            } else {
                crashCause = cause != null ? cause : ite;
                errorStr = formatThrowable(crashCause);
            }
        } catch (AbortError e) {
            aborted = true;
        } catch (UserExitError e) {
            errorStr = "System.exit(" + e.exitCode + ") called";
        } catch (TimeLimitError e) {
            timedOut = true;
        } catch (Throwable t) {
            crashCause = t;
            errorStr = formatThrowable(t);
        } finally {
            capturePs.flush();
            System.setOut(oldOut);
            System.setErr(oldErr);
            System.out.flush();
            System.err.flush();
        }

        if (aborted && (abortReason != null || pendingCommand != null)) {
            return;
        }
        if (timedOut) {
            emitExited(null, stdoutFullCapped(), "Time limit exceeded");
            return;
        }
        String stdoutFull = stdoutCapture.toString(StandardCharsets.UTF_8);
        if (stdoutFull.length() > STDOUT_TOTAL_LIMIT) {
            stdoutFull = capText(stdoutFull, STDOUT_SNIPPET_LIMIT);
        }
        emitExited(capReturnValue(returnVal), capText(stdoutFull, STDOUT_SNIPPET_LIMIT), errorStr, crashCause);
    }

    /**
     * Runs a call plan: decodes values by type tree into whatever Java types
     * the user's method declares (int[] / Integer[] / List<Integer> ...),
     * calls the function or design-class methods, encodes results by type tree.
     */
    @SuppressWarnings("unchecked")
    static final class PlanRunner {
        private static final int MAX_NODES = 100000;
        private final Map<String, Object> plan;
        private final ClassLoader loader;
        private final Class<?> solutionClass;
        private Class<?> nodeClass;
        private List<Map<String, Object>> calls;
        private List<List<Object>> values;

        PlanRunner(Map<String, Object> plan, ClassLoader loader, Class<?> solutionClass) {
            this.plan = plan;
            this.loader = loader;
            this.solutionClass = solutionClass;
        }

        static String nodeSource(String shape) {
            if (shape == null) return null;
            switch (shape) {
                case "nary":
                    return "class Node { public int val; public List<Node> children; public Node() {} "
                        + "public Node(int _val) { val = _val; } "
                        + "public Node(int _val, List<Node> _children) { val = _val; children = _children; } }";
                case "graph":
                    return "class Node { public int val; public List<Node> neighbors; "
                        + "public Node() { val = 0; neighbors = new ArrayList<Node>(); } "
                        + "public Node(int _val) { val = _val; neighbors = new ArrayList<Node>(); } "
                        + "public Node(int _val, ArrayList<Node> _neighbors) { val = _val; neighbors = _neighbors; } }";
                case "random_list":
                    return "class Node { int val; Node next; Node random; "
                        + "public Node(int val) { this.val = val; this.next = null; this.random = null; } }";
                case "tree_next":
                    return "class Node { public int val; public Node left; public Node right; public Node next; "
                        + "public Node() {} public Node(int _val) { val = _val; } "
                        + "public Node(int _val, Node _left, Node _right, Node _next) "
                        + "{ val = _val; left = _left; right = _right; next = _next; } }";
                default:
                    return null;
            }
        }

        static boolean declaresNode(String userCode) {
            // Strip comments: LeetCode templates show the definition commented out.
            String noComments = userCode.replaceAll("(?s)/\\*.*?\\*/", "").replaceAll("//[^\n]*", "");
            return java.util.regex.Pattern.compile("\\bclass\\s+Node\\b").matcher(noComments).find();
        }

        /** Parse values from plan.inputLines (exact 64-bit integers); decode-independent. */
        void prepare() throws Exception {
            calls = (List<Map<String, Object>>) plan.get("calls");
            if (calls == null || calls.isEmpty()) throw new IllegalArgumentException("call plan has no calls");
            if (plan.get("nodeShape") != null) {
                try {
                    nodeClass = loader.loadClass("Node");
                } catch (ClassNotFoundException e) {
                    throw new IllegalArgumentException("class Node not found");
                }
            }
            values = new ArrayList<>();
            List<Object> lines = plan.get("inputLines") instanceof List ? (List<Object>) plan.get("inputLines") : null;
            List<List<Object>> fromLines = null;
            if (lines != null) {
                fromLines = new ArrayList<>();
                if ("design".equals(plan.get("kind"))) {
                    Object argLists = lines.size() > 1 ? Json.parse(String.valueOf(lines.get(1))) : null;
                    if (argLists instanceof List) {
                        for (Object a : (List<Object>) argLists) {
                            fromLines.add(a instanceof List ? (List<Object>) a : new ArrayList<>());
                        }
                    }
                } else {
                    List<Object> one = new ArrayList<>();
                    for (Object l : lines) one.add(Json.parse(String.valueOf(l)));
                    fromLines.add(one);
                }
                if (fromLines.size() != calls.size()) fromLines = null;
            }
            for (int i = 0; i < calls.size(); i++) {
                List<Map<String, Object>> args = argsOf(calls.get(i));
                List<Object> vals = new ArrayList<>();
                for (int k = 0; k < args.size(); k++) {
                    List<Object> src = fromLines != null ? fromLines.get(i) : null;
                    vals.add(src != null && k < src.size() ? src.get(k) : args.get(k).get("value"));
                }
                values.add(vals);
            }
        }

        private static List<Map<String, Object>> argsOf(Map<String, Object> call) {
            Object a = call.get("args");
            return a instanceof List ? (List<Map<String, Object>>) a : Collections.emptyList();
        }

        Object run() throws Exception {
            if ("design".equals(plan.get("kind"))) return runDesign();
            Map<String, Object> call = calls.get(0);
            String entry = asString(plan.get("entry"));
            if (entry == null) entry = asString(call.get("method"));
            List<Map<String, Object>> args = argsOf(call);
            Method m = findByName(solutionClass, entry, args.size());
            if (m == null) throw new NoSuchMethodException("Method not found: Solution." + entry);
            Constructor<?> ctor = solutionClass.getDeclaredConstructor();
            ctor.setAccessible(true);
            Object instance = ctor.newInstance();
            Object[] argv = decodeArgs(args, values.get(0), m.getParameterTypes(), m.getGenericParameterTypes());
            Object res = m.invoke(instance, argv);
            Map<String, Object> output = plan.get("output") instanceof Map ? (Map<String, Object>) plan.get("output") : null;
            if (output != null) {
                int idx = ((Number) output.get("paramIndex")).intValue();
                return encode((Map<String, Object>) args.get(idx).get("type"), argv[idx]);
            }
            return encode((Map<String, Object>) call.get("returns"), res);
        }

        private Object runDesign() throws Exception {
            String className = asString(plan.get("className"));
            Class<?> cls;
            try {
                cls = loader.loadClass(className);
            } catch (ClassNotFoundException e) {
                throw new ClassNotFoundException("Class '" + className + "' not found in code.");
            }
            List<Object> results = new ArrayList<>();
            Object instance = null;
            for (int i = 0; i < calls.size(); i++) {
                Map<String, Object> call = calls.get(i);
                List<Map<String, Object>> args = argsOf(call);
                if (Boolean.TRUE.equals(call.get("ctor"))) {
                    Constructor<?> ctor = null;
                    for (Constructor<?> c : cls.getDeclaredConstructors()) {
                        if (c.getParameterCount() == args.size()) { ctor = c; break; }
                    }
                    if (ctor == null) throw new NoSuchMethodException(className + " has no " + args.size() + "-arg constructor");
                    ctor.setAccessible(true);
                    instance = ctor.newInstance(decodeArgs(args, values.get(i), ctor.getParameterTypes(), ctor.getGenericParameterTypes()));
                    results.add(null);
                } else {
                    String name = asString(call.get("method"));
                    Method m = findByName(cls, name, args.size());
                    if (m == null) throw new NoSuchMethodException("Method '" + name + "' not found on " + className + ".");
                    Object res = m.invoke(instance, decodeArgs(args, values.get(i), m.getParameterTypes(), m.getGenericParameterTypes()));
                    results.add(encode((Map<String, Object>) call.get("returns"), res));
                }
            }
            return results;
        }

        private static Method findByName(Class<?> cls, String name, int arity) {
            for (Class<?> c = cls; c != null && c != Object.class; c = c.getSuperclass()) {
                for (Method m : c.getDeclaredMethods()) {
                    if (m.getName().equals(name) && m.getParameterCount() == arity && !m.isSynthetic()) {
                        m.setAccessible(true);
                        return m;
                    }
                }
            }
            return null;
        }

        private Object[] decodeArgs(List<Map<String, Object>> args, List<Object> vals, Class<?>[] pts, java.lang.reflect.Type[] gts) {
            Object[] out = new Object[args.size()];
            for (int k = 0; k < out.length; k++) {
                out[k] = decode((Map<String, Object>) args.get(k).get("type"), vals.get(k), pts[k], gts[k]);
            }
            return out;
        }

        private static Class<?> rawClass(java.lang.reflect.Type t) {
            if (t instanceof Class) return (Class<?>) t;
            if (t instanceof java.lang.reflect.ParameterizedType) return rawClass(((java.lang.reflect.ParameterizedType) t).getRawType());
            if (t instanceof java.lang.reflect.WildcardType) {
                java.lang.reflect.Type[] ub = ((java.lang.reflect.WildcardType) t).getUpperBounds();
                return ub.length > 0 ? rawClass(ub[0]) : Object.class;
            }
            return Object.class;
        }

        private static java.lang.reflect.Type elementType(java.lang.reflect.Type t) {
            if (t instanceof java.lang.reflect.ParameterizedType) {
                java.lang.reflect.Type[] a = ((java.lang.reflect.ParameterizedType) t).getActualTypeArguments();
                if (a.length == 1) return a[0];
            }
            return Object.class;
        }

        /** Decode JSON `v` by plan type `t` into Java type `target` (generic `gt`). */
        Object decode(Map<String, Object> t, Object v, Class<?> target, java.lang.reflect.Type gt) {
            String kind = t == null ? "any" : asString(t.get("kind"));
            if (v == null) {
                return target.isPrimitive() ? (target == boolean.class ? (Object) false : (Object) 0) : null;
            }
            switch (kind) {
                case "scalar":
                    return decodeScalar(asString(t.get("name")), v, target);
                case "array": {
                    Map<String, Object> of = (Map<String, Object>) t.get("of");
                    List<Object> list = (List<Object>) v;
                    if (target.isArray()) {
                        Class<?> comp = target.getComponentType();
                        Object arr = Array.newInstance(comp, list.size());
                        for (int i = 0; i < list.size(); i++) Array.set(arr, i, decode(of, list.get(i), comp, comp));
                        return arr;
                    }
                    java.lang.reflect.Type et = elementType(gt);
                    Class<?> ec = rawClass(et);
                    if (ec == Object.class) ec = defaultClass(of);
                    Collection<Object> coll = target.isAssignableFrom(ArrayList.class) || target == Object.class
                        ? new ArrayList<>(list.size())
                        : target.isAssignableFrom(LinkedList.class) ? new LinkedList<>() : new ArrayList<>(list.size());
                    for (Object x : list) coll.add(decode(of, x, ec, et));
                    return coll;
                }
                case "ListNode":
                    return Harness.buildList((List<?>) v);
                case "TreeNode":
                    return Harness.buildTree((List<?>) v);
                case "node":
                    return decodeNode(asString(t.get("shape")), (List<Object>) v);
                default:
                    return v;
            }
        }

        private Class<?> defaultClass(Map<String, Object> t) {
            String kind = t == null ? "any" : asString(t.get("kind"));
            switch (kind) {
                case "scalar":
                    switch (asString(t.get("name"))) {
                        case "integer": return Integer.class;
                        case "long": return Long.class;
                        case "double": return Double.class;
                        case "boolean": return Boolean.class;
                        case "character": return Character.class;
                        case "string": return String.class;
                        default: return Object.class;
                    }
                case "array": return List.class;
                case "ListNode": return ListNode.class;
                case "TreeNode": return TreeNode.class;
                case "node": return nodeClass != null ? nodeClass : Object.class;
                default: return Object.class;
            }
        }

        private static Object decodeScalar(String name, Object v, Class<?> target) {
            if (target == String.class || "string".equals(name) && (target == Object.class || target == CharSequence.class)) {
                return String.valueOf(v);
            }
            if (target == char.class || target == Character.class || "character".equals(name) && target == Object.class) {
                String s = String.valueOf(v);
                return s.isEmpty() ? '\0' : s.charAt(0);
            }
            if (v instanceof Number) {
                Number n = (Number) v;
                if (target == int.class || target == Integer.class) return n.intValue();
                if (target == long.class || target == Long.class) return n.longValue();
                if (target == double.class || target == Double.class) return n.doubleValue();
                if (target == float.class || target == Float.class) return n.floatValue();
                if (target == short.class || target == Short.class) return n.shortValue();
                if (target == byte.class || target == Byte.class) return n.byteValue();
                if (target == Object.class || target == Number.class) {
                    if ("long".equals(name)) return n.longValue();
                    if ("double".equals(name)) return n.doubleValue();
                    if ("integer".equals(name)) return n.intValue();
                }
            }
            return v;
        }

        // --- Node codecs (reflective: Node is compiled with the user code) ---
        private Object newNode(int val) {
            try {
                Constructor<?> c = nodeClass.getDeclaredConstructor(int.class);
                c.setAccessible(true);
                return c.newInstance(val);
            } catch (ReflectiveOperationException e) {
                throw new IllegalStateException("cannot construct Node(int): " + e);
            }
        }

        private static java.lang.reflect.Field field(Class<?> c, String name) {
            try {
                java.lang.reflect.Field f = c.getDeclaredField(name);
                f.setAccessible(true);
                return f;
            } catch (NoSuchFieldException e) {
                throw new IllegalStateException("Node has no field '" + name + "'");
            }
        }

        private static Object get(Object o, String name) {
            if (o == null) return null;
            try {
                return field(o.getClass(), name).get(o);
            } catch (IllegalAccessException e) {
                throw new IllegalStateException(e);
            }
        }

        private static void set(Object o, String name, Object v) {
            try {
                field(o.getClass(), name).set(o, v);
            } catch (IllegalAccessException e) {
                throw new IllegalStateException(e);
            }
        }

        private static int intOf(Object o) {
            return ((Number) o).intValue();
        }

        private Object decodeNode(String shape, List<Object> arr) {
            if (arr.isEmpty()) return null;
            switch (shape) {
                case "nary": {
                    if (arr.get(0) == null) return null;
                    Object root = newNode(intOf(arr.get(0)));
                    set(root, "children", new ArrayList<>());
                    ArrayDeque<Object> q = new ArrayDeque<>();
                    q.add(root);
                    int i = 2;
                    while (!q.isEmpty() && i < arr.size()) {
                        Object p = q.poll();
                        List<Object> kids = (List<Object>) get(p, "children");
                        while (i < arr.size() && arr.get(i) != null) {
                            Object c = newNode(intOf(arr.get(i++)));
                            set(c, "children", new ArrayList<>());
                            kids.add(c);
                            q.add(c);
                        }
                        i++;
                    }
                    return root;
                }
                case "graph": {
                    List<Object> nodes = new ArrayList<>();
                    for (int k = 0; k < arr.size(); k++) nodes.add(newNode(k + 1));
                    for (int k = 0; k < arr.size(); k++) {
                        List<Object> nb = (List<Object>) get(nodes.get(k), "neighbors");
                        if (nb == null) { nb = new ArrayList<>(); set(nodes.get(k), "neighbors", nb); }
                        for (Object j : (List<Object>) arr.get(k)) {
                            int idx = intOf(j);
                            if (idx >= 1 && idx <= nodes.size()) nb.add(nodes.get(idx - 1));
                        }
                    }
                    return nodes.get(0);
                }
                case "random_list": {
                    List<Object> nodes = new ArrayList<>();
                    for (Object pr : arr) nodes.add(newNode(intOf(pr instanceof List ? ((List<Object>) pr).get(0) : pr)));
                    for (int k = 0; k < nodes.size(); k++) {
                        set(nodes.get(k), "next", k + 1 < nodes.size() ? nodes.get(k + 1) : null);
                        Object pr = arr.get(k);
                        Object r = pr instanceof List && ((List<Object>) pr).size() > 1 ? ((List<Object>) pr).get(1) : null;
                        if (r instanceof Number && intOf(r) >= 0 && intOf(r) < nodes.size()) set(nodes.get(k), "random", nodes.get(intOf(r)));
                    }
                    return nodes.get(0);
                }
                case "tree_next": {
                    if (arr.get(0) == null) return null;
                    Object root = newNode(intOf(arr.get(0)));
                    ArrayDeque<Object> q = new ArrayDeque<>();
                    q.add(root);
                    int i = 1;
                    while (!q.isEmpty() && i < arr.size()) {
                        Object n = q.poll();
                        if (i < arr.size() && arr.get(i) != null) { Object c = newNode(intOf(arr.get(i))); set(n, "left", c); q.add(c); }
                        i++;
                        if (i < arr.size() && arr.get(i) != null) { Object c = newNode(intOf(arr.get(i))); set(n, "right", c); q.add(c); }
                        i++;
                    }
                    return root;
                }
                default:
                    throw new IllegalArgumentException("Unknown Node shape: " + shape);
            }
        }

        private Object encodeNode(String shape, Object root) {
            List<Object> out = new ArrayList<>();
            if (root == null) return out;
            switch (shape) {
                case "nary": {
                    out.add(get(root, "val"));
                    out.add(null);
                    ArrayDeque<Object> q = new ArrayDeque<>();
                    Set<Object> seen = Collections.newSetFromMap(new IdentityHashMap<>());
                    q.add(root);
                    seen.add(root);
                    while (!q.isEmpty() && out.size() < MAX_NODES) {
                        Object n = q.poll();
                        Object kids = get(n, "children");
                        if (kids instanceof Collection) {
                            for (Object c : (Collection<Object>) kids) {
                                if (c == null || !seen.add(c)) continue;
                                out.add(get(c, "val"));
                                q.add(c);
                            }
                        }
                        out.add(null);
                    }
                    while (!out.isEmpty() && out.get(out.size() - 1) == null) out.remove(out.size() - 1);
                    return out;
                }
                case "graph": {
                    TreeMap<Integer, Object> byVal = new TreeMap<>();
                    ArrayDeque<Object> q = new ArrayDeque<>();
                    Set<Object> seen = Collections.newSetFromMap(new IdentityHashMap<>());
                    q.add(root);
                    seen.add(root);
                    while (!q.isEmpty() && seen.size() <= MAX_NODES) {
                        Object n = q.poll();
                        byVal.put(intOf(get(n, "val")), n);
                        Object nb = get(n, "neighbors");
                        if (nb instanceof Collection) {
                            for (Object x : (Collection<Object>) nb) if (x != null && seen.add(x)) q.add(x);
                        }
                    }
                    int max = byVal.isEmpty() ? 0 : byVal.lastKey();
                    for (int v = 1; v <= max; v++) {
                        List<Object> row = new ArrayList<>();
                        Object n = byVal.get(v);
                        Object nb = n == null ? null : get(n, "neighbors");
                        if (nb instanceof Collection) for (Object x : (Collection<Object>) nb) if (x != null) row.add(get(x, "val"));
                        out.add(row);
                    }
                    return out;
                }
                case "random_list": {
                    List<Object> nodes = new ArrayList<>();
                    IdentityHashMap<Object, Integer> index = new IdentityHashMap<>();
                    for (Object n = root; n != null && !index.containsKey(n) && nodes.size() < MAX_NODES; n = get(n, "next")) {
                        index.put(n, nodes.size());
                        nodes.add(n);
                    }
                    for (Object n : nodes) {
                        Object r = get(n, "random");
                        out.add(new ArrayList<>(Arrays.asList(get(n, "val"), r == null ? null : index.get(r))));
                    }
                    return out;
                }
                case "tree_next": {
                    List<Object> level = new ArrayList<>(Collections.singletonList(root));
                    Set<Object> seen = Collections.newSetFromMap(new IdentityHashMap<>());
                    while (!level.isEmpty() && out.size() < MAX_NODES) {
                        Set<Object> visited = Collections.newSetFromMap(new IdentityHashMap<>());
                        for (Object cur = level.get(0); cur != null && visited.add(cur) && out.size() < MAX_NODES; cur = get(cur, "next")) {
                            out.add(get(cur, "val"));
                        }
                        out.add("#");
                        List<Object> nxt = new ArrayList<>();
                        for (Object n : level) {
                            if (!seen.add(n)) continue;
                            if (get(n, "left") != null) nxt.add(get(n, "left"));
                            if (get(n, "right") != null) nxt.add(get(n, "right"));
                        }
                        level = nxt;
                    }
                    return out;
                }
                default:
                    throw new IllegalArgumentException("Unknown Node shape: " + shape);
            }
        }

        /** Encode a Java value by plan type into JSON-friendly objects. */
        Object encode(Map<String, Object> t, Object v) {
            String kind = t == null ? "any" : asString(t.get("kind"));
            if ("void".equals(kind)) return null;
            if (v == null) return null;
            switch (kind) {
                case "array": {
                    Map<String, Object> of = (Map<String, Object>) t.get("of");
                    List<Object> out = new ArrayList<>();
                    if (v.getClass().isArray()) {
                        for (int i = 0; i < Array.getLength(v); i++) out.add(encode(of, Array.get(v, i)));
                        return out;
                    }
                    if (v instanceof Iterable) {
                        for (Object x : (Iterable<Object>) v) out.add(encode(of, x));
                        return out;
                    }
                    return Harness.toJsonFriendly(v);
                }
                case "ListNode":
                    return Summarizer.serializeList((ListNode) v, MAX_NODES);
                case "TreeNode":
                    return Summarizer.serializeTree((TreeNode) v, MAX_NODES);
                case "node":
                    return encodeNode(asString(t.get("shape")), v);
                case "scalar":
                    if (v instanceof Character) return String.valueOf(v);
                    if ("double".equals(asString(t.get("name"))) && v instanceof Number) return ((Number) v).doubleValue();
                    return Harness.toJsonFriendly(v);
                default:
                    return Harness.toJsonFriendly(v);
            }
        }
    }

    /** Cap a returnValue's serialized form so one event line stays bounded. */
    private Object capReturnValue(Object returnVal) {
        if (returnVal == null) return null;
        String json = Json.stringify(returnVal);
        if (json.length() <= RETURN_VALUE_LIMIT) return returnVal;
        return json.substring(0, RETURN_VALUE_LIMIT) + "...[truncated]";
    }

    private String formatThrowable(Throwable t) {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        return remapSolutionLines(sw.toString());
    }

    /**
     * Rewrite stack-frame line numbers for the instrumented user class to
     * user-relative lines (the compiled source has HEADER_LINES of preamble).
     */
    private static final java.util.regex.Pattern SOLUTION_LINE =
        java.util.regex.Pattern.compile("(Solution\\.java:)(\\d+)");

    private static String remapSolutionLines(String stack) {
        java.util.regex.Matcher m = SOLUTION_LINE.matcher(stack);
        StringBuilder sb = new StringBuilder();
        while (m.find()) {
            int ln = Integer.parseInt(m.group(2)) - HEADER_LINES;
            m.appendReplacement(sb, m.group(1) + Math.max(1, ln));
        }
        m.appendTail(sb);
        return sb.toString();
    }

    /**
     * Find the method matching name and param count, using metaData param
     * types to pick the right overload.
     */
    private Method findMethod(Class<?> cls, String name, List<Map<String, Object>> paramsMeta) {
        List<Method> candidates = new ArrayList<>();
        for (Method m : cls.getDeclaredMethods()) {
            if (m.getName().equals(name) && m.getParameterCount() == paramsMeta.size()) {
                candidates.add(m);
            }
        }
        for (Method m : cls.getMethods()) {
            if (m.getName().equals(name) && m.getParameterCount() == paramsMeta.size()
                    && !candidates.contains(m)) {
                candidates.add(m);
            }
        }
        if (candidates.isEmpty()) return null;
        if (candidates.size() == 1 || paramsMeta.isEmpty()) return candidates.get(0);
        Method best = null;
        int bestScore = -1;
        for (Method m : candidates) {
            int score = 0;
            Class<?>[] pts = m.getParameterTypes();
            boolean ok = true;
            for (int i = 0; i < pts.length; i++) {
                String type = asString(paramsMeta.get(i).get("type"));
                int s = paramTypeScore(pts[i], type);
                if (s < 0) {
                    ok = false;
                    break;
                }
                score += s;
            }
            if (ok && score > bestScore) {
                bestScore = score;
                best = m;
            }
        }
        return best != null ? best : candidates.get(0);
    }

    /** Score a declared param type against a metaData type; higher = closer. */
    private static int paramTypeScore(Class<?> pt, String metaType) {
        if (metaType == null) return 1;
        switch (metaType) {
            case "integer":
                if (pt == int.class) return 3;
                if (pt == Integer.class) return 2;
                if (pt == long.class || pt == Long.class) return 1;
                return -1;
            case "long":
                if (pt == long.class) return 3;
                if (pt == Long.class) return 2;
                if (pt == int.class || pt == Integer.class) return 1;
                return -1;
            case "double":
                if (pt == double.class) return 3;
                if (pt == Double.class) return 2;
                if (pt == float.class || pt == Float.class) return 1;
                return -1;
            case "boolean":
                if (pt == boolean.class) return 3;
                if (pt == Boolean.class) return 2;
                return -1;
            case "character":
                if (pt == char.class) return 3;
                if (pt == Character.class) return 2;
                return -1;
            case "string":
                if (pt == String.class) return 3;
                return -1;
            case "integer[]":
                if (pt == int[].class) return 3;
                if (pt == Integer[].class) return 2;
                if (pt == long[].class) return 1;
                return -1;
            case "long[]":
                if (pt == long[].class) return 3;
                if (pt == Long[].class) return 2;
                return -1;
            case "double[]":
                if (pt == double[].class) return 3;
                if (pt == Double[].class) return 2;
                return -1;
            case "boolean[]":
                if (pt == boolean[].class) return 3;
                if (pt == Boolean[].class) return 2;
                return -1;
            case "character[]":
                if (pt == char[].class) return 3;
                if (pt == Character[].class) return 2;
                return -1;
            case "string[]":
                if (pt == String[].class) return 3;
                return -1;
            case "integer[][]":
                if (pt == int[][].class) return 3;
                if (pt == Integer[][].class) return 2;
                return -1;
            case "character[][]":
                if (pt == char[][].class) return 3;
                return -1;
            case "string[][]":
                if (pt == String[][].class) return 3;
                return -1;
            case "list<integer>":
                if (pt == List.class) return 3;
                if (pt == Collection.class) return 1;
                return -1;
            case "list<string>":
                if (pt == List.class) return 3;
                if (pt == Collection.class) return 1;
                return -1;
            case "list<list<integer>>":
            case "list<list<string>>":
                if (pt == List.class) return 3;
                return -1;
            case "TreeNode":
                if (pt == TreeNode.class) return 3;
                return -1;
            case "ListNode":
                if (pt == ListNode.class) return 3;
                return -1;
            case "ListNode[]":
                if (pt == ListNode[].class) return 3;
                return -1;
            default:
                return 1;
        }
    }

    private Object[] coerceArgs(Object[] args, Class<?>[] paramTypes) {
        Object[] out = new Object[args.length];
        for (int i = 0; i < args.length; i++) {
            out[i] = coerceValue(args[i], paramTypes[i]);
        }
        return out;
    }

    private Object coerceValue(Object val, Class<?> target) {
        if (val == null || target.isInstance(val)) return val;
        if (target == int.class || target == Integer.class) {
            return ((Number) val).intValue();
        }
        if (target == long.class || target == Long.class) {
            return ((Number) val).longValue();
        }
        if (target == double.class || target == Double.class) {
            return ((Number) val).doubleValue();
        }
        if (target == float.class || target == Float.class) {
            return ((Number) val).floatValue();
        }
        if (target == boolean.class || target == Boolean.class) {
            return (Boolean) val;
        }
        if (target == char.class || target == Character.class) {
            if (val instanceof Character) return val;
            String s = String.valueOf(val);
            return s.isEmpty() ? '\0' : s.charAt(0);
        }
        return val;
    }

    // -------------------------------------------------------------------------
    // AST Source Instrumentor (jdk.compiler com.sun.source.tree)
    // -------------------------------------------------------------------------

    private String instrumentSource(String source, StringBuilder diagOut) throws IOException {
        JavaFileObject srcObj = new StringJavaFileObject("Solution", source);
        DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
        JavacTask task = (JavacTask) compiler.getTask(
            null,
            stdFileManager,
            diags,
            List.of("--limit-modules", "java.base", "-proc:none", "-implicit:none", "-Xlint:none"),
            null,
            List.of(srcObj)
        );
        Iterable<? extends CompilationUnitTree> units = task.parse();
        boolean hasError = false;
        for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
            if (d.getKind() == Diagnostic.Kind.ERROR) {
                hasError = true;
                long ln = Math.max(1, d.getLineNumber() - HEADER_LINES);
                diagOut.append("line ").append(ln).append(": ").append(d.getMessage(null)).append("\n");
            }
        }
        if (hasError) return null;

        SourcePositions sp = Trees.instance(task).getSourcePositions();
        CompilationUnitTree cu = units.iterator().next();
        LineMap lineMap = cu.getLineMap();

        AstRewriter rewriter = new AstRewriter(source, cu, sp, lineMap, HEADER_LINES);
        return rewriter.rewrite();
    }

    private Map<String, byte[]> compileInMemory(String className, String source, StringBuilder diagOut) {
        JavaFileObject srcObj = new StringJavaFileObject(className, source);
        DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
        InMemoryFileManager memFm = new InMemoryFileManager(stdFileManager, jrtListCache);
        List<String> options = List.of(
            "--limit-modules", "java.base",
            "-proc:none",
            "-implicit:none",
            "-g:lines,source",
            "-Xlint:none"
        );
        JavaCompiler.CompilationTask task = compiler.getTask(
            null,
            memFm,
            diags,
            options,
            null,
            List.of(srcObj)
        );
        boolean ok = Boolean.TRUE.equals(task.call());
        if (!ok) {
            for (Diagnostic<? extends JavaFileObject> d : diags.getDiagnostics()) {
                if (d.getKind() == Diagnostic.Kind.ERROR) {
                    long ln = Math.max(1, d.getLineNumber() - HEADER_LINES);
                    diagOut.append("line ").append(ln).append(": ")
                           .append(d.getMessage(null)).append("\n");
                }
            }
            return null;
        }
        return memFm.getClassBytes();
    }

    static String asString(Object o) {
        return o == null ? null : String.valueOf(o);
    }

    public static void main(String[] args) throws Exception {
        BufferedReader protoIn = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        PrintStream protoOut = System.out;
        PrintStream protoErr = System.err;

        LcJavaDaemon daemon = new LcJavaDaemon(protoIn, protoOut, protoErr);
        daemon.warmupCompiler();

        Map<String, Object> ready = new LinkedHashMap<>();
        ready.put("event", "ready");
        daemon.emit(ready);

        // All stdin reading happens on the reader thread so commands can abort a
        // running session; the main thread consumes the queue in order.
        daemon.startStdinReader();

        while (!daemon.daemonQuitting) {
            Map<String, Object> msg;
            if (daemon.pendingCommand != null) {
                msg = daemon.pendingCommand;
                daemon.pendingCommand = null;
            } else {
                try {
                    msg = daemon.cmdQueue.take();
                } catch (InterruptedException e) {
                    break;
                }
                // EOF-quit sentinel is a bare map with cmd=quit.
            }

            String cmd = asString(msg.get("cmd"));
            if ("start".equals(cmd)) {
                daemon.abortReason = null;
                try {
                    daemon.runSession(msg);
                } catch (AbortError e) {
                    // Aborted by quit/start while paused; loop re-checks state.
                    if (daemon.daemonQuitting) break;
                } catch (Throwable t) {
                    daemon.emitExited(null, "", t.getClass().getSimpleName() + ": " + t.getMessage());
                }
            } else if ("stop".equals(cmd)) {
                daemon.emit(Map.of("event", "cancelled"));
            } else if ("quit".equals(cmd)) {
                break;
            } else {
                daemon.emitError("Unknown command: " + cmd);
            }
        }
    }

    // -------------------------------------------------------------------------
    // AST Rewriter
    // -------------------------------------------------------------------------

    static final class AstRewriter {
        private final String src;
        private final CompilationUnitTree cu;
        private final SourcePositions sp;
        private final LineMap lineMap;
        private final int headerLines;

        AstRewriter(String src, CompilationUnitTree cu, SourcePositions sp, LineMap lineMap, int headerLines) {
            this.src = src;
            this.cu = cu;
            this.sp = sp;
            this.lineMap = lineMap;
            this.headerLines = headerLines;
        }

        String rewrite() {
            StringBuilder out = new StringBuilder(src.length() + 1024);
            // Collect all top-level and nested ClassTrees' methods to rewrite in source order.
            List<MethodTree> methods = new ArrayList<>();
            collectMethods(cu.getTypeDecls(), methods);
            methods.sort(Comparator.comparingLong(m -> sp.getStartPosition(cu, m.getBody())));

            int cursor = 0;
            for (MethodTree m : methods) {
                BlockTree body = m.getBody();
                if (body == null) continue;
                int bodyStart = (int) sp.getStartPosition(cu, body);
                int bodyEnd = (int) sp.getEndPosition(cu, body);
                if (bodyStart < cursor || bodyEnd < bodyStart) continue;

                out.append(src, cursor, bodyStart);
                String methodName = m.getName().toString();
                List<String> params = new ArrayList<>();
                for (VariableTree p : m.getParameters()) {
                    params.add(p.getName().toString());
                }
                if (!m.getModifiers().getFlags().contains(javax.lang.model.element.Modifier.STATIC)) {
                    ClassTree owner = (ClassTree) TreePath.getPath(cu, m).getParentPath().getLeaf();
                    for (Tree member : owner.getMembers()) {
                        if (member instanceof VariableTree field
                                && !field.getModifiers().getFlags().contains(javax.lang.model.element.Modifier.STATIC)) {
                            params.add("this." + field.getName());
                        }
                    }
                }
                out.append("{ LcJavaDaemon.Dbg.enter(").append(quoteJava(methodName)).append("); try ");
                rewriteBlock(body, methodName, params, out);
                out.append(" catch (RuntimeException | Error __lc_dbg_ex) { ");
                emitRecordCrash(userLine(body), methodName, params, out);
                out.append(" throw __lc_dbg_ex; } finally { LcJavaDaemon.Dbg.exit(); } }");
                cursor = bodyEnd;
            }
            out.append(src, cursor, src.length());
            return out.toString();
        }

        private void collectMethods(List<? extends Tree> decls, List<MethodTree> out) {
            if (decls == null) return;
            for (Tree t : decls) {
                if (t instanceof ClassTree) {
                    ClassTree ct = (ClassTree) t;
                    for (Tree member : ct.getMembers()) {
                        if (member instanceof MethodTree) {
                            MethodTree mt = (MethodTree) member;
                            // Skip constructors (returnType == null) and abstract/empty-body methods
                            if (mt.getReturnType() != null && mt.getBody() != null) {
                                out.add(mt);
                            }
                        } else if (member instanceof ClassTree) {
                            collectMethods(List.of(member), out);
                        }
                    }
                }
            }
        }

        private int userLine(Tree node) {
            long pos = sp.getStartPosition(cu, node);
            if (pos < 0) return 1;
            int ln = (int) lineMap.getLineNumber(pos) - headerLines;
            return Math.max(1, ln);
        }

        /**
         * Pad the output with newlines so the next emitted text lands on the
         * instrumented line matching the given user line (user + headerLines).
         * Keeps compiled line numbers (stack traces, compile errors) equal to
         * user lines minus the header offset.
         */
        private void alignLine(int userLine, StringBuilder out) {
            int target = userLine + headerLines;
            int current = 1;
            for (int i = 0; i < out.length(); i++) {
                if (out.charAt(i) == '\n') current++;
            }
            while (current < target) {
                out.append('\n');
                current++;
            }
        }

        private void emitStep(int line, String fn, List<String> scopeVars, StringBuilder out) {
            alignLine(line, out);
            out.append("if (LcJavaDaemon.Dbg.shouldStop(").append(line).append(")) LcJavaDaemon.Dbg.pause(")
               .append(line).append(", ").append(quoteJava(fn));
            for (String v : scopeVars) {
                out.append(", ").append(quoteJava(v)).append(", ").append(v);
            }
            out.append("); ");
        }

        private void emitRecordCrash(int line, String fn, List<String> scopeVars, StringBuilder out) {
            out.append("LcJavaDaemon.Dbg.recordCrash(__lc_dbg_ex, ")
               .append(line).append(", ").append(quoteJava(fn));
            for (String v : scopeVars) {
                out.append(", ").append(quoteJava(v)).append(", ").append(v);
            }
            out.append(");");
        }

        private void rewriteBlock(BlockTree block, String fn, List<String> outerVars, StringBuilder out) {
            out.append("{ ");
            List<String> vars = new ArrayList<>(outerVars);
            Set<String> declaredUninit = new HashSet<>();
            Deque<Object[]> crashTries = new ArrayDeque<>();
            boolean hooked = false;
            List<? extends StatementTree> stmts = block.getStatements();
            for (int i = 0; i < stmts.size(); i++) {
                StatementTree stmt = stmts.get(i);
                if (isShadowedMultiDecl(stmt, block)) {
                    continue; // duplicate tree of a multi-declaration, already emitted
                }
                if (!(stmt instanceof BlockTree) && !(stmt instanceof EmptyStatementTree) && !(stmt instanceof ClassTree)) {
                    emitStep(userLine(stmt), fn, vars, out);
                    hooked = true;
                }
                int varsBefore = vars.size();
                rewriteStatement(stmt, fn, vars, declaredUninit, out);
                appendStmtSep(out);
                if (vars.size() > varsBefore && i + 1 < stmts.size()) {
                    out.append("try { ");
                    crashTries.push(new Object[]{ userLine(stmt), new ArrayList<>(vars) });
                }
            }
            if (!hooked) {
                // Empty (or hookless) body: keep an abort/limit check per iteration
                // so `for(;;){}` / `while(true);` stay interruptible.
                alignLine(userLine(block), out);
                out.append("LcJavaDaemon.Dbg.checkAbort(").append(userLine(block)).append("); ");
            }
            while (!crashTries.isEmpty()) {
                Object[] entry = crashTries.pop();
                int ln = (Integer) entry[0];
                @SuppressWarnings("unchecked")
                List<String> snapVars = (List<String>) entry[1];
                out.append(" } catch (RuntimeException | Error __lc_dbg_ex) { ");
                emitRecordCrash(ln, fn, snapVars, out);
                out.append(" throw __lc_dbg_ex; }");
            }
            out.append(" }");
        }

        /**
         * javac's parse() reports one overlapping JCVariableDecl per declared
         * variable for a multi-declaration statement ("int a, b;"), all sharing
         * the same start position. Emit the step hook only for the widest span
         * (the first variable, whose tree covers the whole declaration) and skip
         * the shadowed duplicates.
         */
        private boolean isShadowedMultiDecl(StatementTree stmt, BlockTree block) {
            if (!(stmt instanceof VariableTree)) return false;
            if (block == null) return false; // top-level call: no siblings to check
            long start = sp.getStartPosition(cu, stmt);
            long end = sp.getEndPosition(cu, stmt);
            for (StatementTree other : block.getStatements()) {
                if (other == stmt || !(other instanceof VariableTree)) continue;
                long oStart = sp.getStartPosition(cu, other);
                long oEnd = sp.getEndPosition(cu, other);
                if (oStart == start && oEnd > end) {
                    return true; // a wider declaration tree at the same position exists
                }
            }
            return false;
        }

        private void rewriteAsBlock(StatementTree stmt, String fn, List<String> vars, StringBuilder out) {
            if (stmt instanceof BlockTree) {
                rewriteBlock((BlockTree) stmt, fn, vars, out);
            } else {
                out.append("{ ");
                if (stmt instanceof EmptyStatementTree || stmt instanceof ClassTree) {
                    // Empty loop body: keep an abort/limit check per iteration.
                    alignLine(userLine(stmt), out);
                    out.append("LcJavaDaemon.Dbg.checkAbort(").append(userLine(stmt)).append("); ");
                } else {
                    emitStep(userLine(stmt), fn, vars, out);
                }
                rewriteStatement(stmt, fn, new ArrayList<>(vars), new HashSet<>(), out);
                out.append(" }");
            }
        }

        private void rewriteStatement(
            StatementTree stmt,
            String fn,
            List<String> vars,
            Set<String> declaredUninit,
            StringBuilder out
        ) {
            if (stmt instanceof BlockTree) {
                rewriteBlock((BlockTree) stmt, fn, vars, out);
            } else if (stmt instanceof IfTree) {
                IfTree it = (IfTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, it);
                int thenStart = (int) sp.getStartPosition(cu, it.getThenStatement());
                out.append(src, s0, thenStart);
                rewriteAsBlock(it.getThenStatement(), fn, vars, out);
                if (it.getElseStatement() != null) {
                    out.append(" else ");
                    rewriteAsBlock(it.getElseStatement(), fn, vars, out);
                }
            } else if (stmt instanceof ForLoopTree) {
                ForLoopTree fl = (ForLoopTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, fl);
                int bodyStart = (int) sp.getStartPosition(cu, fl.getStatement());
                out.append(src, s0, bodyStart);
                List<String> loopVars = new ArrayList<>(vars);
                for (StatementTree init : fl.getInitializer()) {
                    if (init instanceof VariableTree) {
                        VariableTree vt = (VariableTree) init;
                        if (vt.getInitializer() != null) {
                            addUnique(loopVars, vt.getName().toString());
                        }
                    }
                }
                rewriteAsBlock(fl.getStatement(), fn, loopVars, out);
            } else if (stmt instanceof EnhancedForLoopTree) {
                EnhancedForLoopTree ef = (EnhancedForLoopTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, ef);
                int bodyStart = (int) sp.getStartPosition(cu, ef.getStatement());
                out.append(src, s0, bodyStart);
                List<String> loopVars = new ArrayList<>(vars);
                addUnique(loopVars, ef.getVariable().getName().toString());
                rewriteAsBlock(ef.getStatement(), fn, loopVars, out);
            } else if (stmt instanceof WhileLoopTree) {
                WhileLoopTree wl = (WhileLoopTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, wl);
                int bodyStart = (int) sp.getStartPosition(cu, wl.getStatement());
                out.append(src, s0, bodyStart);
                rewriteAsBlock(wl.getStatement(), fn, vars, out);
            } else if (stmt instanceof DoWhileLoopTree) {
                DoWhileLoopTree dw = (DoWhileLoopTree) stmt;
                int bodyEnd = (int) sp.getEndPosition(cu, dw.getStatement());
                int dwEnd = (int) sp.getEndPosition(cu, dw);
                out.append("do ");
                rewriteAsBlock(dw.getStatement(), fn, vars, out);
                out.append(src, bodyEnd, dwEnd);
            } else if (stmt instanceof TryTree) {
                TryTree tt = (TryTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, tt);
                int blkStart = (int) sp.getStartPosition(cu, tt.getBlock());
                out.append(src, s0, blkStart);
                List<String> tryVars = new ArrayList<>(vars);
                for (Tree res : tt.getResources()) {
                    if (res instanceof VariableTree) {
                        addUnique(tryVars, ((VariableTree) res).getName().toString());
                    }
                }
                rewriteBlock(tt.getBlock(), fn, tryVars, out);
                for (CatchTree ct : tt.getCatches()) {
                    int cs0 = (int) sp.getStartPosition(cu, ct);
                    int cBlkStart = (int) sp.getStartPosition(cu, ct.getBlock());
                    out.append(" ").append(src, cs0, cBlkStart);
                    List<String> catchVars = new ArrayList<>(vars);
                    addUnique(catchVars, ct.getParameter().getName().toString());
                    rewriteBlock(ct.getBlock(), fn, catchVars, out);
                }
                if (tt.getFinallyBlock() != null) {
                    out.append(" finally ");
                    rewriteBlock(tt.getFinallyBlock(), fn, vars, out);
                }
            } else if (stmt instanceof SynchronizedTree) {
                SynchronizedTree st = (SynchronizedTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, st);
                int blkStart = (int) sp.getStartPosition(cu, st.getBlock());
                out.append(src, s0, blkStart);
                rewriteBlock(st.getBlock(), fn, vars, out);
            } else if (stmt instanceof LabeledStatementTree) {
                LabeledStatementTree lt = (LabeledStatementTree) stmt;
                out.append(lt.getLabel().toString()).append(": ");
                rewriteStatement(lt.getStatement(), fn, vars, declaredUninit, out);
            } else if (stmt instanceof SwitchTree) {
                SwitchTree sw = (SwitchTree) stmt;
                int s0 = (int) sp.getStartPosition(cu, sw);
                int s1 = (int) sp.getEndPosition(cu, sw);
                boolean hasRuleCase = false;
                for (CaseTree ct : sw.getCases()) {
                    if (ct.getCaseKind() == CaseTree.CaseKind.RULE) {
                        hasRuleCase = true;
                        break;
                    }
                }
                if (hasRuleCase) {
                    out.append(src, s0, s1);
                } else {
                    int exprEnd = (int) sp.getEndPosition(cu, sw.getExpression());
                    out.append(src, s0, exprEnd).append(" {\n");
                    for (CaseTree ct : sw.getCases()) {
                        List<? extends StatementTree> cStmts = ct.getStatements();
                        int c0 = (int) sp.getStartPosition(cu, ct);
                        if (cStmts == null || cStmts.isEmpty()) {
                            int c1 = (int) sp.getEndPosition(cu, ct);
                            out.append(src, c0, c1).append("\n");
                        } else {
                            int firstStart = (int) sp.getStartPosition(cu, cStmts.get(0));
                            out.append(src, c0, firstStart).append("\n");
                            List<String> caseVars = new ArrayList<>(vars);
                            Set<String> caseUninit = new HashSet<>();
                            for (StatementTree cs : cStmts) {
                                if (!(cs instanceof BlockTree) && !(cs instanceof EmptyStatementTree)) {
                                    emitStep(userLine(cs), fn, caseVars, out);
                                }
                                rewriteStatement(cs, fn, caseVars, caseUninit, out);
                                appendStmtSep(out);
                            }
                        }
                    }
                    out.append("}");
                }
            } else {
                int s0 = (int) sp.getStartPosition(cu, stmt);
                int s1 = (int) sp.getEndPosition(cu, stmt);
                if (stmt instanceof ExpressionStatementTree) {
                    ExpressionTree expr = ((ExpressionStatementTree) stmt).getExpression();
                    if (expr instanceof MethodInvocationTree && isExitCall((MethodInvocationTree) expr)) {
                        MethodInvocationTree invoke = (MethodInvocationTree) expr;
                        List<? extends ExpressionTree> args = invoke.getArguments();
                        String argText = args.isEmpty() ? "0"
                            : src.substring(
                                (int) sp.getStartPosition(cu, args.get(0)),
                                (int) sp.getEndPosition(cu, args.get(0)));
                        out.append("LcJavaDaemon.Dbg.userExit(").append(argText).append(");");
                    } else {
                        out.append(src, s0, s1);
                    }
                } else {
                    out.append(src, s0, s1);
                }
                if (stmt instanceof VariableTree) {
                    VariableTree vt = (VariableTree) stmt;
                    String name = vt.getName().toString();
                    if (vt.getInitializer() != null) {
                        addUnique(vars, name);
                        declaredUninit.remove(name);
                    } else {
                        declaredUninit.add(name);
                    }
                } else if (stmt instanceof ExpressionStatementTree) {
                    ExpressionTree expr = ((ExpressionStatementTree) stmt).getExpression();
                    if (expr instanceof AssignmentTree) {
                        ExpressionTree lhs = ((AssignmentTree) expr).getVariable();
                        if (lhs instanceof IdentifierTree) {
                            String name = ((IdentifierTree) lhs).getName().toString();
                            if (declaredUninit.remove(name)) {
                                addUnique(vars, name);
                            }
                        }
                    }
                }
            }
        }

        /** True when this expression is a call to System.exit / Runtime.exit / halt. */
        private boolean isExitCall(MethodInvocationTree invoke) {
            ExpressionTree meth = invoke.getMethodSelect();
            if (!(meth instanceof MemberSelectTree)) return false;
            String name = ((MemberSelectTree) meth).getIdentifier().toString();
            if (!"exit".equals(name) && !"halt".equals(name)) return false;
            ExpressionTree selected = ((MemberSelectTree) meth).getExpression();
            String selectedText = src.substring(
                (int) Math.max(0, sp.getStartPosition(cu, selected)),
                (int) sp.getEndPosition(cu, selected)).trim();
            return selectedText.equals("System") || selectedText.equals("Runtime.getRuntime()");
        }

        /** Append a statement separator unless the emitted text already ends one. */
        private void appendStmtSep(StringBuilder out) {
            int n = out.length();
            if (n > 0) {
                char c = out.charAt(n - 1);
                if (c == ';' || c == '}') return;
            }
            out.append(';');
        }

        private static void addUnique(List<String> list, String name) {
            if (!list.contains(name)) list.add(name);
        }

        private static String quoteJava(String s) {
            StringBuilder sb = new StringBuilder(s.length() + 2);
            sb.append('"');
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                if (c == '\\') sb.append("\\\\");
                else if (c == '"') sb.append("\\\"");
                else if (c == '\n') sb.append("\\n");
                else if (c == '\r') sb.append("\\r");
                else sb.append(c);
            }
            sb.append('"');
            return sb.toString();
        }
    }

    // -------------------------------------------------------------------------
    // In-Memory Compilation Helpers
    // -------------------------------------------------------------------------

    static final class StringJavaFileObject extends SimpleJavaFileObject {
        private final String code;

        StringJavaFileObject(String name, String code) {
            super(URI.create("string:///" + name.replace('.', '/') + Kind.SOURCE.extension), Kind.SOURCE);
            this.code = code;
        }

        @Override
        public CharSequence getCharContent(boolean ignoreEncodingErrors) {
            return code;
        }
    }

    static final class BytesJavaFileObject extends SimpleJavaFileObject {
        private final ByteArrayOutputStream baos = new ByteArrayOutputStream();

        BytesJavaFileObject(String name, Kind kind) {
            super(URI.create("mem:///" + name.replace('.', '/') + kind.extension), kind);
        }

        @Override
        public OutputStream openOutputStream() {
            return baos;
        }

        byte[] getBytes() {
            return baos.toByteArray();
        }
    }

    static final class InMemoryFileManager extends ForwardingJavaFileManager<StandardJavaFileManager> {
        private final Map<String, BytesJavaFileObject> outputs = new LinkedHashMap<>();
        private final Map<String, List<JavaFileObject>> listCache;

        InMemoryFileManager(StandardJavaFileManager fm, Map<String, List<JavaFileObject>> listCache) {
            super(fm);
            this.listCache = listCache;
        }

        @Override
        public Iterable<JavaFileObject> list(
            Location location,
            String packageName,
            Set<JavaFileObject.Kind> kinds,
            boolean recurse
        ) throws IOException {
            if (!recurse && (location == StandardLocation.PLATFORM_CLASS_PATH || location.getName().contains("SYSTEM_MODULES"))) {
                String key = location.getName() + "|" + packageName + "|" + kinds;
                List<JavaFileObject> cached = listCache.get(key);
                if (cached != null) return cached;
                Iterable<JavaFileObject> res = super.list(location, packageName, kinds, false);
                List<JavaFileObject> copy = new ArrayList<>();
                for (JavaFileObject f : res) copy.add(f);
                listCache.put(key, copy);
                return copy;
            }
            return super.list(location, packageName, kinds, recurse);
        }

        @Override
        public JavaFileObject getJavaFileForOutput(
            Location location,
            String className,
            JavaFileObject.Kind kind,
            FileObject sibling
        ) {
            BytesJavaFileObject obj = new BytesJavaFileObject(className, kind);
            outputs.put(className, obj);
            return obj;
        }

        Map<String, byte[]> getClassBytes() {
            Map<String, byte[]> res = new LinkedHashMap<>();
            for (Map.Entry<String, BytesJavaFileObject> e : outputs.entrySet()) {
                res.put(e.getKey(), e.getValue().getBytes());
            }
            return res;
        }
    }

    static final class InMemoryClassLoader extends ClassLoader {
        private final Map<String, byte[]> classes;

        InMemoryClassLoader(Map<String, byte[]> classes, ClassLoader parent) {
            super(parent);
            this.classes = classes;
        }

        @Override
        protected Class<?> findClass(String name) throws ClassNotFoundException {
            byte[] bytes = classes.get(name);
            if (bytes != null) {
                return defineClass(name, bytes, 0, bytes.length);
            }
            return super.findClass(name);
        }
    }

    // -------------------------------------------------------------------------
    // LeetCode Harness: Deserializer & Serializer
    // -------------------------------------------------------------------------

    static final class Harness {
        static Object[] deserializeArgs(List<Map<String, Object>> paramsMeta, String testCase) {
            List<String> lines = new ArrayList<>();
            if (testCase != null && !testCase.isEmpty()) {
                for (String raw : testCase.replace("\r\n", "\n").split("\n")) {
                    String t = raw.trim();
                    if (!t.isEmpty()) lines.add(t);
                }
            }
            Object[] out = new Object[paramsMeta.size()];
            for (int i = 0; i < paramsMeta.size(); i++) {
                String type = asString(paramsMeta.get(i).get("type"));
                Object parsed = i < lines.size() ? Json.parse(lines.get(i)) : null;
                out[i] = convertInput(parsed, type);
            }
            return out;
        }

        @SuppressWarnings("unchecked")
        static Object convertInput(Object val, String type) {
            if (val == null || type == null) return val;
            switch (type) {
                case "integer":
                    return ((Number) val).intValue();
                case "long":
                    return ((Number) val).longValue();
                case "double":
                    return ((Number) val).doubleValue();
                case "boolean":
                    return (Boolean) val;
                case "character": {
                    String s = String.valueOf(val);
                    return s.isEmpty() ? '\0' : s.charAt(0);
                }
                case "string":
                    return String.valueOf(val);
                case "integer[]": {
                    List<?> list = (List<?>) val;
                    int[] arr = new int[list.size()];
                    for (int i = 0; i < list.size(); i++) arr[i] = ((Number) list.get(i)).intValue();
                    return arr;
                }
                case "long[]": {
                    List<?> list = (List<?>) val;
                    long[] arr = new long[list.size()];
                    for (int i = 0; i < list.size(); i++) arr[i] = ((Number) list.get(i)).longValue();
                    return arr;
                }
                case "double[]": {
                    List<?> list = (List<?>) val;
                    double[] arr = new double[list.size()];
                    for (int i = 0; i < list.size(); i++) arr[i] = ((Number) list.get(i)).doubleValue();
                    return arr;
                }
                case "boolean[]": {
                    List<?> list = (List<?>) val;
                    boolean[] arr = new boolean[list.size()];
                    for (int i = 0; i < list.size(); i++) arr[i] = (Boolean) list.get(i);
                    return arr;
                }
                case "character[]": {
                    List<?> list = (List<?>) val;
                    char[] arr = new char[list.size()];
                    for (int i = 0; i < list.size(); i++) {
                        String s = String.valueOf(list.get(i));
                        arr[i] = s.isEmpty() ? '\0' : s.charAt(0);
                    }
                    return arr;
                }
                case "string[]": {
                    List<?> list = (List<?>) val;
                    String[] arr = new String[list.size()];
                    for (int i = 0; i < list.size(); i++) arr[i] = String.valueOf(list.get(i));
                    return arr;
                }
                case "integer[][]": {
                    List<?> outer = (List<?>) val;
                    int[][] arr = new int[outer.size()][];
                    for (int i = 0; i < outer.size(); i++) arr[i] = (int[]) convertInput(outer.get(i), "integer[]");
                    return arr;
                }
                case "character[][]": {
                    List<?> outer = (List<?>) val;
                    char[][] arr = new char[outer.size()][];
                    for (int i = 0; i < outer.size(); i++) arr[i] = (char[]) convertInput(outer.get(i), "character[]");
                    return arr;
                }
                case "string[][]": {
                    List<?> outer = (List<?>) val;
                    String[][] arr = new String[outer.size()][];
                    for (int i = 0; i < outer.size(); i++) arr[i] = (String[]) convertInput(outer.get(i), "string[]");
                    return arr;
                }
                case "list<integer>": {
                    List<?> list = (List<?>) val;
                    List<Integer> res = new ArrayList<>(list.size());
                    for (Object o : list) res.add(((Number) o).intValue());
                    return res;
                }
                case "list<string>": {
                    List<?> list = (List<?>) val;
                    List<String> res = new ArrayList<>(list.size());
                    for (Object o : list) res.add(String.valueOf(o));
                    return res;
                }
                case "list<list<integer>>": {
                    List<?> outer = (List<?>) val;
                    List<List<Integer>> res = new ArrayList<>(outer.size());
                    for (Object o : outer) res.add((List<Integer>) convertInput(o, "list<integer>"));
                    return res;
                }
                case "list<list<string>>": {
                    List<?> outer = (List<?>) val;
                    List<List<String>> res = new ArrayList<>(outer.size());
                    for (Object o : outer) res.add((List<String>) convertInput(o, "list<string>"));
                    return res;
                }
                case "TreeNode":
                    return buildTree((List<?>) val);
                case "ListNode":
                    return buildList((List<?>) val);
                case "ListNode[]": {
                    List<?> outer = (List<?>) val;
                    ListNode[] arr = new ListNode[outer.size()];
                    for (int i = 0; i < outer.size(); i++) arr[i] = buildList((List<?>) outer.get(i));
                    return arr;
                }
                default:
                    return val;
            }
        }

        static TreeNode buildTree(List<?> arr) {
            if (arr == null || arr.isEmpty() || arr.get(0) == null) return null;
            TreeNode root = new TreeNode(((Number) arr.get(0)).intValue());
            ArrayDeque<TreeNode> q = new ArrayDeque<>();
            q.add(root);
            int i = 1;
            while (!q.isEmpty() && i < arr.size()) {
                TreeNode cur = q.poll();
                if (i < arr.size()) {
                    Object leftVal = arr.get(i++);
                    if (leftVal != null) {
                        cur.left = new TreeNode(((Number) leftVal).intValue());
                        q.add(cur.left);
                    }
                }
                if (i < arr.size()) {
                    Object rightVal = arr.get(i++);
                    if (rightVal != null) {
                        cur.right = new TreeNode(((Number) rightVal).intValue());
                        q.add(cur.right);
                    }
                }
            }
            return root;
        }

        static ListNode buildList(List<?> arr) {
            if (arr == null || arr.isEmpty()) return null;
            ListNode dummy = new ListNode(0);
            ListNode tail = dummy;
            for (Object o : arr) {
                if (o == null) continue;
                tail.next = new ListNode(((Number) o).intValue());
                tail = tail.next;
            }
            return dummy.next;
        }

        static Object serializeReturn(String returnType, Object[] args, Object rawRes) {
            if ("void".equals(returnType)) {
                return null;
            }
            if (rawRes == null) return null;
            if (rawRes instanceof TreeNode) {
                return Summarizer.serializeTree((TreeNode) rawRes, 1024);
            }
            if (rawRes instanceof ListNode) {
                return Summarizer.serializeList((ListNode) rawRes, 1024);
            }
            return toJsonFriendly(rawRes);
        }

        static Object toJsonFriendly(Object v) {
            if (v == null || v instanceof Boolean || v instanceof Number || v instanceof String) return v;
            if (v instanceof Character) return String.valueOf(v);
            if (v instanceof TreeNode) return Summarizer.serializeTree((TreeNode) v, 1024);
            if (v instanceof ListNode) return Summarizer.serializeList((ListNode) v, 1024);
            if (v.getClass().isArray()) {
                int len = Array.getLength(v);
                List<Object> list = new ArrayList<>(len);
                for (int i = 0; i < len; i++) list.add(toJsonFriendly(Array.get(v, i)));
                return list;
            }
            if (v instanceof Collection<?>) {
                List<Object> list = new ArrayList<>();
                for (Object x : (Collection<?>) v) list.add(toJsonFriendly(x));
                return list;
            }
            if (v instanceof Map<?, ?>) {
                Map<String, Object> m = new LinkedHashMap<>();
                for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                    m.put(String.valueOf(e.getKey()), toJsonFriendly(e.getValue()));
                }
                return m;
            }
            return String.valueOf(v);
        }
    }

    // -------------------------------------------------------------------------
    // Variable Summarizer (matches dbg_daemon.py)
    // -------------------------------------------------------------------------

    static final class Summarizer {
        static final int MAX_NODES = 64;
        static final int MAX_DEPTH = 3;
        static final int MAX_ITEMS = 32;

        static List<Object> serializeTree(TreeNode node, int maxNodes) {
            List<Object> out = new ArrayList<>();
            List<TreeNode> q = new ArrayList<>();
            q.add(node);
            Set<TreeNode> seen = Collections.newSetFromMap(new IdentityHashMap<>());
            int head = 0;
            int count = 0;
            while (head < q.size() && count < maxNodes) {
                TreeNode cur = q.get(head++);
                if (cur == null) {
                    out.add(null);
                } else {
                    if (seen.contains(cur)) {
                        out.add("<cycle>");
                        continue;
                    }
                    seen.add(cur);
                    out.add(cur.val);
                    count++;
                    q.add(cur.left);
                    q.add(cur.right);
                }
            }
            while (!out.isEmpty() && out.get(out.size() - 1) == null) {
                out.remove(out.size() - 1);
            }
            return out;
        }

        static List<Object> serializeList(ListNode node, int maxNodes) {
            List<Object> out = new ArrayList<>();
            Set<ListNode> seen = Collections.newSetFromMap(new IdentityHashMap<>());
            ListNode cur = node;
            while (cur != null && out.size() < maxNodes) {
                if (seen.contains(cur)) {
                    out.add("<cycle>");
                    break;
                }
                seen.add(cur);
                out.add(cur.val);
                cur = cur.next;
            }
            if (cur != null && out.size() >= maxNodes) {
                out.add("...");
            }
            return out;
        }

        private static Map<String, Object> dInt(long n) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "int");
            m.put("v", Long.toString(n));
            return m;
        }

        private static Map<String, Object> dFloat(double f) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "float");
            if (Double.isNaN(f)) m.put("v", "NaN");
            else if (Double.isInfinite(f)) m.put("v", f > 0 ? "Inf" : "-Inf");
            else m.put("v", f);
            return m;
        }

        private static List<Object> serializeTreeDVal(TreeNode node, int maxNodes) {
            List<Object> out = new ArrayList<>();
            List<TreeNode> q = new ArrayList<>();
            q.add(node);
            Set<TreeNode> seen = Collections.newSetFromMap(new IdentityHashMap<>());
            int head = 0, count = 0;
            while (head < q.size() && count < maxNodes) {
                TreeNode cur = q.get(head++);
                if (cur == null) {
                    out.add(null);
                } else {
                    if (seen.contains(cur)) {
                        Map<String, Object> c = new LinkedHashMap<>();
                        c.put("k", "raw"); c.put("text", "<cycle>");
                        out.add(c);
                        continue;
                    }
                    seen.add(cur);
                    out.add(dInt(cur.val));
                    count++;
                    q.add(cur.left);
                    q.add(cur.right);
                }
            }
            while (!out.isEmpty() && out.get(out.size() - 1) == null) out.remove(out.size() - 1);
            return out;
        }

        private static Map<String, Object> serializeListDVal(ListNode node, int maxNodes) {
            List<Object> out = new ArrayList<>();
            Map<ListNode, Integer> seen = new IdentityHashMap<>();
            ListNode cur = node;
            Integer cycleTo = null;
            while (cur != null && out.size() < maxNodes) {
                Integer prevIdx = seen.get(cur);
                if (prevIdx != null) {
                    cycleTo = prevIdx;
                    break;
                }
                seen.put(cur, out.size());
                out.add(dInt(cur.val));
                cur = cur.next;
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "list");
            m.put("val", dInt(node.val));
            m.put("nodes", out);
            if (cycleTo != null) m.put("cycleTo", cycleTo);
            return m;
        }

        static Object summarize(Object val) {
            return summarize(val, 0, MAX_DEPTH, MAX_ITEMS, Collections.newSetFromMap(new IdentityHashMap<>()), null, 0);
        }

        static Object summarize(Object val, List<Object> refTable) {
            return summarize(val, 0, MAX_DEPTH, MAX_ITEMS, Collections.newSetFromMap(new IdentityHashMap<>()), refTable, 0);
        }

        static Object summarizeSlice(Object val, List<Object> refTable, int start, int count) {
            return summarize(val, 0, 2, count, Collections.newSetFromMap(new IdentityHashMap<>()), refTable, start);
        }

        private static Map<String, Object> attachRef(Map<String, Object> m, Object val, boolean trunc, List<Object> refTable) {
            if (trunc && refTable != null) {
                refTable.add(val);
                m.put("ref", refTable.size() - 1);
            }
            return m;
        }

        private static Object summarize(Object val, int depth, int maxDepth, int maxItems, Set<Object> seen, List<Object> refTable, int start) {
            if (val == null) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "null");
                return m;
            }
            if (val instanceof Boolean) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "bool"); m.put("v", val);
                return m;
            }
            if (val instanceof Integer || val instanceof Long || val instanceof Short || val instanceof Byte) {
                return dInt(((Number) val).longValue());
            }
            if (val instanceof java.math.BigInteger) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "int"); m.put("v", val.toString()); m.put("t", "BigInteger");
                return m;
            }
            if (val instanceof Float || val instanceof Double) {
                return dFloat(((Number) val).doubleValue());
            }
            if (val instanceof Character) {
                char c = (Character) val;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "char"); m.put("v", String.valueOf(c)); m.put("code", (int) c);
                return m;
            }
            if (val instanceof String) {
                String s = (String) val;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "str");
                if (s.length() > 256) {
                    m.put("v", s.substring(0, 256)); m.put("len", s.length()); m.put("trunc", true);
                } else {
                    m.put("v", s);
                }
                return m;
            }
            if (val instanceof TreeNode) {
                TreeNode tn = (TreeNode) val;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "tree");
                m.put("val", dInt(tn.val));
                m.put("nodes", serializeTreeDVal(tn, MAX_NODES));
                return m;
            }
            if (val instanceof ListNode) {
                return serializeListDVal((ListNode) val, MAX_NODES);
            }
            if (seen.contains(val)) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "raw"); m.put("text", "<cycle>");
                return m;
            }

            if (val.getClass().isArray()) {
                int len = Array.getLength(val);
                String tName = val.getClass().getComponentType().getSimpleName() + "[]";
                if (depth >= maxDepth) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "seq"); m.put("t", tName); m.put("len", len); m.put("items", Collections.emptyList());
                    return attachRef(m, val, len > 0, refTable);
                }
                seen.add(val);
                try {
                    int s = Math.min(start, len);
                    int end = Math.min(len, s + maxItems);
                    List<Object> items = new ArrayList<>(end - s);
                    for (int i = s; i < end; i++) items.add(summarize(Array.get(val, i), depth + 1, maxDepth, maxItems, seen, refTable, 0));
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "seq"); m.put("t", tName); m.put("len", len); m.put("items", items);
                    return attachRef(m, val, end < len, refTable);
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof Set<?>) {
                Set<?> set = (Set<?>) val;
                String tName = val.getClass().getSimpleName();
                int len = set.size();
                if (depth >= maxDepth) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "set"); m.put("t", tName); m.put("len", len); m.put("items", Collections.emptyList());
                    return attachRef(m, val, len > 0, refTable);
                }
                seen.add(val);
                try {
                    List<Object> items = new ArrayList<>();
                    int i = 0, end = start + maxItems;
                    for (Object x : set) {
                        if (i >= end) break;
                        if (i >= start) items.add(summarize(x, depth + 1, maxDepth, maxItems, seen, refTable, 0));
                        i++;
                    }
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "set"); m.put("t", tName); m.put("len", len); m.put("items", items);
                    return attachRef(m, val, end < len, refTable);
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof Map<?, ?>) {
                Map<?, ?> map = (Map<?, ?>) val;
                String tName = val.getClass().getSimpleName();
                int len = map.size();
                if (depth >= maxDepth) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "map"); m.put("t", tName); m.put("len", len); m.put("entries", Collections.emptyList());
                    return attachRef(m, val, len > 0, refTable);
                }
                seen.add(val);
                try {
                    List<Object> entries = new ArrayList<>();
                    int i = 0, end = start + maxItems;
                    for (Map.Entry<?, ?> e : map.entrySet()) {
                        if (i >= end) break;
                        if (i >= start) {
                            entries.add(Arrays.asList(
                                summarize(e.getKey(), depth + 1, maxDepth, maxItems, seen, refTable, 0),
                                summarize(e.getValue(), depth + 1, maxDepth, maxItems, seen, refTable, 0)
                            ));
                        }
                        i++;
                    }
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "map"); m.put("t", tName); m.put("len", len); m.put("entries", entries);
                    return attachRef(m, val, end < len, refTable);
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof Collection<?>) {
                Collection<?> col = (Collection<?>) val;
                String tName = val.getClass().getSimpleName();
                String sub = null;
                if (val instanceof PriorityQueue<?>) sub = "heap";
                else if (val instanceof Deque<?>) sub = "deque";
                else if (val instanceof Stack<?>) sub = "stack";
                else if (val instanceof Queue<?>) sub = "queue";
                int len = col.size();
                if (depth >= maxDepth) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "seq"); if (sub != null) m.put("sub", sub); m.put("t", tName); m.put("len", len); m.put("items", Collections.emptyList());
                    return attachRef(m, val, len > 0, refTable);
                }
                seen.add(val);
                try {
                    List<Object> items = new ArrayList<>();
                    int i = 0, end = start + maxItems;
                    for (Object x : col) {
                        if (i >= end) break;
                        if (i >= start) items.add(summarize(x, depth + 1, maxDepth, maxItems, seen, refTable, 0));
                        i++;
                    }
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "seq"); if (sub != null) m.put("sub", sub); m.put("t", tName); m.put("len", len); m.put("items", items);
                    return attachRef(m, val, end < len, refTable);
                } finally {
                    seen.remove(val);
                }
            }

            // Custom user classes: reflect non-static fields into DVal struct
            Class<?> cls = val.getClass();
            String clsName = cls.getSimpleName();
            if (clsName.isEmpty()) clsName = cls.getName();
            String pkg = cls.getPackage() != null ? cls.getPackage().getName() : "";
            if (!pkg.startsWith("java.") && !pkg.startsWith("jdk.") && !pkg.startsWith("sun.")) {
                if (depth >= maxDepth) {
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("k", "struct"); m.put("t", clsName); m.put("fields", Collections.emptyList());
                    return attachRef(m, val, true, refTable);
                }
                seen.add(val);
                try {
                    List<Object> fields = new ArrayList<>();
                    int idx = 0, end = start + maxItems;
                    boolean more = false;
                    for (Field f : cls.getDeclaredFields()) {
                        if (Modifier.isStatic(f.getModifiers()) || f.isSynthetic()) continue;
                        if (idx >= end) { more = true; break; }
                        if (idx >= start) {
                            try {
                                f.setAccessible(true);
                                fields.add(Arrays.asList(f.getName(), summarize(f.get(val), depth + 1, maxDepth, maxItems, seen, refTable, 0)));
                            } catch (Throwable ignored) {}
                        }
                        idx++;
                    }
                    if (!fields.isEmpty()) {
                        Map<String, Object> m = new LinkedHashMap<>();
                        m.put("k", "struct"); m.put("t", clsName); m.put("fields", fields);
                        return attachRef(m, val, more, refTable);
                    }
                } finally {
                    seen.remove(val);
                }
            }

            String r = safeToString(val);
            if (r.length() > 160) r = r.substring(0, 160) + "...";
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "raw"); m.put("t", clsName); m.put("text", r);
            return m;
        }

        private static String safeToString(Object val) {
            try {
                return String.valueOf(val);
            } catch (Throwable t) {
                return "<" + val.getClass().getSimpleName() + ">";
            }
        }
    }

    // -------------------------------------------------------------------------
    // Expression Evaluator for `eval` command
    // -------------------------------------------------------------------------

    static final class ExprEval {
        private final String s;
        private final Map<String, Object> locals;
        private int pos;

        private ExprEval(String s, Map<String, Object> locals) {
            this.s = s;
            this.locals = locals;
            this.pos = 0;
        }

        static Object eval(String expr, Map<String, Object> locals) {
            ExprEval p = new ExprEval(expr.trim(), locals);
            Object v = p.parseTernary();
            p.skipWs();
            if (p.pos < p.s.length()) {
                throw new IllegalArgumentException("Unexpected token at: " + p.s.substring(p.pos));
            }
            return v;
        }

        private void skipWs() {
            while (pos < s.length() && Character.isWhitespace(s.charAt(pos))) pos++;
        }

        private boolean match(String tok) {
            skipWs();
            if (s.startsWith(tok, pos)) {
                // Guard against matching "=" inside "==", "<" inside "<=", etc.
                if (tok.length() == 1) {
                    char c = tok.charAt(0);
                    int next = pos + 1;
                    if (next < s.length()) {
                        char nc = s.charAt(next);
                        if ((c == '<' || c == '>' || c == '=' || c == '!') && nc == '=') return false;
                        if ((c == '&' && nc == '&') || (c == '|' && nc == '|')) return false;
                        if ((c == '<' && nc == '<') || (c == '>' && nc == '>')) return false;
                    }
                }
                pos += tok.length();
                return true;
            }
            return false;
        }

        private Object parseTernary() {
            Object cond = parseOr();
            if (match("?")) {
                Object t = parseTernary();
                if (!match(":")) throw new IllegalArgumentException("Expected ':' in ternary");
                Object f = parseTernary();
                return toBool(cond) ? t : f;
            }
            return cond;
        }

        private Object parseOr() {
            Object v = parseAnd();
            while (match("||")) {
                Object r = parseAnd();
                v = toBool(v) || toBool(r);
            }
            return v;
        }

        private Object parseAnd() {
            Object v = parseBitOr();
            while (match("&&")) {
                Object r = parseBitOr();
                v = toBool(v) && toBool(r);
            }
            return v;
        }

        private Object parseBitOr() {
            Object v = parseBitXor();
            while (match("|")) {
                v = toLong(v) | toLong(parseBitXor());
            }
            return v;
        }

        private Object parseBitXor() {
            Object v = parseBitAnd();
            while (match("^")) {
                v = toLong(v) ^ toLong(parseBitAnd());
            }
            return v;
        }

        private Object parseBitAnd() {
            Object v = parseEquality();
            while (match("&")) {
                v = toLong(v) & toLong(parseEquality());
            }
            return v;
        }

        private Object parseEquality() {
            Object v = parseRelational();
            while (true) {
                if (match("==")) {
                    v = equalsOp(v, parseRelational());
                } else if (match("!=")) {
                    v = !equalsOp(v, parseRelational());
                } else {
                    return v;
                }
            }
        }

        private Object parseRelational() {
            Object v = parseShift();
            while (true) {
                if (match("<=")) v = cmp(v, parseShift()) <= 0;
                else if (match(">=")) v = cmp(v, parseShift()) >= 0;
                else if (match("<")) v = cmp(v, parseShift()) < 0;
                else if (match(">")) v = cmp(v, parseShift()) > 0;
                else return v;
            }
        }

        private Object parseShift() {
            Object v = parseAdd();
            while (true) {
                if (match("<<")) v = toLong(v) << toLong(parseAdd());
                else if (match(">>")) v = toLong(v) >> toLong(parseAdd());
                else return v;
            }
        }

        private Object parseAdd() {
            Object v = parseMul();
            while (true) {
                if (match("+")) {
                    Object r = parseMul();
                    if (v instanceof String || r instanceof String) {
                        v = String.valueOf(v) + String.valueOf(r);
                    } else if (isFloat(v) || isFloat(r)) {
                        v = toDouble(v) + toDouble(r);
                    } else if (v instanceof Integer && r instanceof Integer) {
                        // Java int arithmetic wraps silently and stays int.
                        v = (int) (toLong(v) + toLong(r));
                    } else {
                        v = narrowLong(toLong(v) + toLong(r));
                    }
                } else if (match("-")) {
                    Object r = parseMul();
                    if (isFloat(v) || isFloat(r)) {
                        v = toDouble(v) - toDouble(r);
                    } else if (v instanceof Integer && r instanceof Integer) {
                        v = (int) (toLong(v) - toLong(r));
                    } else {
                        v = narrowLong(toLong(v) - toLong(r));
                    }
                } else {
                    return v;
                }
            }
        }

        private Object parseMul() {
            Object v = parseUnary();
            while (true) {
                if (match("*")) {
                    Object r = parseUnary();
                    if (isFloat(v) || isFloat(r)) {
                        v = toDouble(v) * toDouble(r);
                    } else if (v instanceof Integer && r instanceof Integer) {
                        v = (int) (toLong(v) * toLong(r));
                    } else {
                        v = narrowLong(toLong(v) * toLong(r));
                    }
                } else if (match("/")) {
                    Object r = parseUnary();
                    v = (isFloat(v) || isFloat(r)) ? (toDouble(v) / toDouble(r)) : narrowLong(toLong(v) / toLong(r));
                } else if (match("%")) {
                    Object r = parseUnary();
                    v = (isFloat(v) || isFloat(r)) ? (toDouble(v) % toDouble(r)) : narrowLong(toLong(v) % toLong(r));
                } else {
                    return v;
                }
            }
        }

        private Object parseUnary() {
            if (match("!")) return !toBool(parseUnary());
            if (match("~")) return ~toLong(parseUnary());
            if (match("-")) {
                Object v = parseUnary();
                return isFloat(v) ? -toDouble(v) : narrowLong(-toLong(v));
            }
            if (match("+")) return parseUnary();
            return parsePostfix();
        }

        private Object parsePostfix() {
            Object v = parsePrimary();
            while (true) {
                skipWs();
                if (match(".")) {
                    String name = readIdent();
                    skipWs();
                    if (match("(")) {
                        List<Object> args = new ArrayList<>();
                        if (!match(")")) {
                            do {
                                args.add(parseTernary());
                            } while (match(","));
                            if (!match(")")) throw new IllegalArgumentException("Expected ')'");
                        }
                        v = invokeMember(v, name, args);
                    } else {
                        v = accessField(v, name);
                    }
                } else if (match("[")) {
                    Object idx = parseTernary();
                    if (!match("]")) throw new IllegalArgumentException("Expected ']'");
                    v = accessIndex(v, idx);
                } else {
                    return v;
                }
            }
        }

        private Object parsePrimary() {
            skipWs();
            if (pos >= s.length()) throw new IllegalArgumentException("Unexpected end of expression");
            char c = s.charAt(pos);
            if (c == '(') {
                pos++;
                Object v = parseTernary();
                if (!match(")")) throw new IllegalArgumentException("Expected ')'");
                return v;
            }
            if (c == '"') return readString('"');
            if (c == '\'') {
                String ch = readString('\'');
                return ch.isEmpty() ? '\0' : ch.charAt(0);
            }
            if (Character.isDigit(c)) return readNumber();
            if (Character.isJavaIdentifierStart(c)) {
                String id = readIdent();
                if ("true".equals(id)) return Boolean.TRUE;
                if ("false".equals(id)) return Boolean.FALSE;
                if ("null".equals(id)) return null;
                if ("this".equals(id) && match(".")) id += "." + readIdent();
                if (locals.containsKey(id)) return locals.get(id);
                throw new IllegalArgumentException("Unknown variable: " + id);
            }
            throw new IllegalArgumentException("Unexpected char: " + c);
        }

        private String readIdent() {
            skipWs();
            int start = pos;
            if (pos >= s.length() || !Character.isJavaIdentifierStart(s.charAt(pos))) {
                throw new IllegalArgumentException("Expected identifier at pos " + pos);
            }
            pos++;
            while (pos < s.length() && Character.isJavaIdentifierPart(s.charAt(pos))) pos++;
            return s.substring(start, pos);
        }

        private String readString(char quote) {
            pos++; // skip opening quote
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = s.charAt(pos++);
                if (c == quote) return sb.toString();
                if (c == '\\' && pos < s.length()) {
                    char n = s.charAt(pos++);
                    if (n == 'n') sb.append('\n');
                    else if (n == 't') sb.append('\t');
                    else if (n == 'r') sb.append('\r');
                    else sb.append(n);
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string literal");
        }

        private Number readNumber() {
            int start = pos;
            boolean isFloat = false;
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (Character.isDigit(c)) {
                    pos++;
                } else if (c == '.' && !isFloat) {
                    isFloat = true;
                    pos++;
                } else {
                    break;
                }
            }
            String num = s.substring(start, pos);
            if (isFloat) return Double.parseDouble(num);
            long lv = Long.parseLong(num);
            return narrowLong(lv);
        }

        private static Object accessField(Object target, String name) {
            if (target == null) throw new NullPointerException("Cannot read field '" + name + "' of null");
            if (target.getClass().isArray() && "length".equals(name)) {
                return Array.getLength(target);
            }
            Class<?> cls = target.getClass();
            while (cls != null) {
                try {
                    Field f = cls.getDeclaredField(name);
                    f.setAccessible(true);
                    return f.get(target);
                } catch (NoSuchFieldException ignored) {
                    cls = cls.getSuperclass();
                } catch (IllegalAccessException e) {
                    throw new RuntimeException(e);
                }
            }
            throw new IllegalArgumentException("No field '" + name + "' on " + target.getClass().getSimpleName());
        }

        private static Object accessIndex(Object target, Object idx) {
            if (target == null) throw new NullPointerException("Cannot index null");
            if (target.getClass().isArray()) {
                return Array.get(target, ((Number) idx).intValue());
            }
            if (target instanceof List<?>) {
                return ((List<?>) target).get(((Number) idx).intValue());
            }
            if (target instanceof Map<?, ?>) {
                return ((Map<?, ?>) target).get(idx);
            }
            if (target instanceof String) {
                return ((String) target).charAt(((Number) idx).intValue());
            }
            throw new IllegalArgumentException("Cannot index " + target.getClass().getSimpleName());
        }

        private static Object invokeMember(Object target, String name, List<Object> args) {
            if (target == null) throw new NullPointerException("Cannot call '" + name + "' on null");
            if (args.isEmpty()) {
                if ("size".equals(name) && target instanceof Collection<?>) return ((Collection<?>) target).size();
                if ("size".equals(name) && target instanceof Map<?, ?>) return ((Map<?, ?>) target).size();
                if ("length".equals(name) && target instanceof CharSequence) return ((CharSequence) target).length();
                if ("isEmpty".equals(name) && target instanceof Collection<?>) return ((Collection<?>) target).isEmpty();
                if ("isEmpty".equals(name) && target instanceof Map<?, ?>) return ((Map<?, ?>) target).isEmpty();
                if ("isEmpty".equals(name) && target instanceof String) return ((String) target).isEmpty();
                if ("toString".equals(name)) return target.toString();
            } else if (args.size() == 1) {
                Object a0 = args.get(0);
                if ("get".equals(name) && target instanceof Map<?, ?>) return ((Map<?, ?>) target).get(a0);
                if ("get".equals(name) && target instanceof List<?>) return ((List<?>) target).get(((Number) a0).intValue());
                if ("containsKey".equals(name) && target instanceof Map<?, ?>) return ((Map<?, ?>) target).containsKey(a0);
                if ("contains".equals(name) && target instanceof Collection<?>) return ((Collection<?>) target).contains(a0);
                if ("charAt".equals(name) && target instanceof CharSequence) return ((CharSequence) target).charAt(((Number) a0).intValue());
            }
            // Fallback reflection for public methods matching name & arg count
            for (Method m : target.getClass().getMethods()) {
                if (m.getName().equals(name) && m.getParameterCount() == args.size()) {
                    try {
                        m.setAccessible(true);
                        return m.invoke(target, args.toArray());
                    } catch (Exception e) {
                        throw new RuntimeException(e.getCause() != null ? e.getCause() : e);
                    }
                }
            }
            throw new IllegalArgumentException("No method '" + name + "'(" + args.size() + ") on " + target.getClass().getSimpleName());
        }

        private static boolean toBool(Object v) {
            if (v instanceof Boolean) return (Boolean) v;
            if (v instanceof Number) return ((Number) v).doubleValue() != 0;
            return v != null;
        }

        private static boolean isFloat(Object v) {
            return v instanceof Double || v instanceof Float;
        }

        private static double toDouble(Object v) {
            if (v instanceof Number) return ((Number) v).doubleValue();
            if (v instanceof Character) return (Character) v;
            throw new IllegalArgumentException("Not a number: " + v);
        }

        private static long toLong(Object v) {
            if (v instanceof Number) return ((Number) v).longValue();
            if (v instanceof Character) return (Character) v;
            throw new IllegalArgumentException("Not a number: " + v);
        }

        private static Number narrowLong(long lv) {
            if (lv >= Integer.MIN_VALUE && lv <= Integer.MAX_VALUE) return (int) lv;
            return lv;
        }

        private static boolean equalsOp(Object a, Object b) {
            if (a == b) return true;
            if (a == null || b == null) return false;
            if (a instanceof Number && b instanceof Number) {
                return Double.compare(((Number) a).doubleValue(), ((Number) b).doubleValue()) == 0;
            }
            return a.equals(b);
        }

        private static int cmp(Object a, Object b) {
            if (a instanceof Number && b instanceof Number) {
                return Double.compare(((Number) a).doubleValue(), ((Number) b).doubleValue());
            }
            if (a instanceof String && b instanceof String) {
                return ((String) a).compareTo((String) b);
            }
            throw new IllegalArgumentException("Cannot compare " + a + " and " + b);
        }
    }

    // -------------------------------------------------------------------------
    // Zero-Dependency JSON Parser & Serializer
    // -------------------------------------------------------------------------

    static final class Json {
        private final String s;
        private int pos;

        private Json(String s) {
            this.s = s;
            this.pos = 0;
        }

        static Object parse(String s) {
            Json p = new Json(s);
            Object v = p.parseValue();
            p.skipWs();
            if (p.pos < p.s.length()) {
                throw new IllegalArgumentException("Trailing JSON content at " + p.pos);
            }
            return v;
        }

        private void skipWs() {
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++;
                else break;
            }
        }

        private Object parseValue() {
            skipWs();
            if (pos >= s.length()) throw new IllegalArgumentException("Unexpected EOF");
            char c = s.charAt(pos);
            switch (c) {
                case '{': return parseObject();
                case '[': return parseArray();
                case '"': return parseString();
                case 't': expect("true"); return Boolean.TRUE;
                case 'f': expect("false"); return Boolean.FALSE;
                case 'n': expect("null"); return null;
                default:
                    if (c == '-' || (c >= '0' && c <= '9')) return parseNumber();
                    throw new IllegalArgumentException("Unexpected char '" + c + "' at " + pos);
            }
        }

        private void expect(String lit) {
            if (!s.startsWith(lit, pos)) {
                throw new IllegalArgumentException("Expected " + lit + " at " + pos);
            }
            pos += lit.length();
        }

        private Map<String, Object> parseObject() {
            pos++; // '{'
            Map<String, Object> map = new LinkedHashMap<>();
            skipWs();
            if (pos < s.length() && s.charAt(pos) == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWs();
                if (pos >= s.length() || s.charAt(pos) != '"') {
                    throw new IllegalArgumentException("Expected string key at " + pos);
                }
                String key = parseString();
                skipWs();
                if (pos >= s.length() || s.charAt(pos) != ':') {
                    throw new IllegalArgumentException("Expected ':' at " + pos);
                }
                pos++;
                Object val = parseValue();
                map.put(key, val);
                skipWs();
                if (pos >= s.length()) throw new IllegalArgumentException("Unterminated object");
                char c = s.charAt(pos++);
                if (c == '}') return map;
                if (c != ',') throw new IllegalArgumentException("Expected ',' or '}' at " + (pos - 1));
            }
        }

        private List<Object> parseArray() {
            pos++; // '['
            List<Object> list = new ArrayList<>();
            skipWs();
            if (pos < s.length() && s.charAt(pos) == ']') {
                pos++;
                return list;
            }
            while (true) {
                list.add(parseValue());
                skipWs();
                if (pos >= s.length()) throw new IllegalArgumentException("Unterminated array");
                char c = s.charAt(pos++);
                if (c == ']') return list;
                if (c != ',') throw new IllegalArgumentException("Expected ',' or ']' at " + (pos - 1));
            }
        }

        private String parseString() {
            pos++; // '"'
            StringBuilder sb = new StringBuilder();
            while (pos < s.length()) {
                char c = s.charAt(pos++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    if (pos >= s.length()) throw new IllegalArgumentException("Unterminated escape");
                    char e = s.charAt(pos++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            if (pos + 4 > s.length()) throw new IllegalArgumentException("Invalid \\u escape");
                            sb.append((char) Integer.parseInt(s.substring(pos, pos + 4), 16));
                            pos += 4;
                            break;
                        default:
                            sb.append(e);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string");
        }

        private Number parseNumber() {
            int start = pos;
            if (s.charAt(pos) == '-') pos++;
            boolean isFloat = false;
            while (pos < s.length()) {
                char c = s.charAt(pos);
                if (c >= '0' && c <= '9') {
                    pos++;
                } else if (c == '.' || c == 'e' || c == 'E') {
                    isFloat = true;
                    pos++;
                    if ((c == 'e' || c == 'E') && pos < s.length() && (s.charAt(pos) == '+' || s.charAt(pos) == '-')) {
                        pos++;
                    }
                } else {
                    break;
                }
            }
            String num = s.substring(start, pos);
            if (isFloat) return Double.parseDouble(num);
            long lv = Long.parseLong(num);
            if (lv >= Integer.MIN_VALUE && lv <= Integer.MAX_VALUE) return (int) lv;
            return lv;
        }

        static String stringify(Object v) {
            StringBuilder sb = new StringBuilder();
            write(v, sb);
            return sb.toString();
        }

        private static void write(Object v, StringBuilder sb) {
            if (v == null) {
                sb.append("null");
            } else if (v instanceof Boolean) {
                sb.append(((Boolean) v) ? "true" : "false");
            } else if (v instanceof Number) {
                if (v instanceof Double) {
                    double d = (Double) v;
                    if (Double.isNaN(d) || Double.isInfinite(d)) sb.append("null");
                    else sb.append(d);
                } else if (v instanceof Float) {
                    float f = (Float) v;
                    if (Float.isNaN(f) || Float.isInfinite(f)) sb.append("null");
                    else sb.append(f);
                } else {
                    sb.append(v);
                }
            } else if (v instanceof String) {
                writeString((String) v, sb);
            } else if (v instanceof Character) {
                writeString(String.valueOf(v), sb);
            } else if (v instanceof Map<?, ?>) {
                sb.append('{');
                boolean first = true;
                for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                    if (!first) sb.append(',');
                    first = false;
                    writeString(String.valueOf(e.getKey()), sb);
                    sb.append(':');
                    write(e.getValue(), sb);
                }
                sb.append('}');
            } else if (v instanceof Collection<?>) {
                sb.append('[');
                boolean first = true;
                for (Object x : (Collection<?>) v) {
                    if (!first) sb.append(',');
                    first = false;
                    write(x, sb);
                }
                sb.append(']');
            } else if (v.getClass().isArray()) {
                sb.append('[');
                int len = Array.getLength(v);
                for (int i = 0; i < len; i++) {
                    if (i > 0) sb.append(',');
                    write(Array.get(v, i), sb);
                }
                sb.append(']');
            } else {
                writeString(String.valueOf(v), sb);
            }
        }

        private static void writeString(String s, StringBuilder sb) {
            sb.append('"');
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) {
                            sb.append(String.format("\\u%04x", (int) c));
                        } else {
                            sb.append(c);
                        }
                }
            }
            sb.append('"');
        }
    }
}
