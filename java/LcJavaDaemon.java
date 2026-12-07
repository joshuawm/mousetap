// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (c) 2026 unkernel / lc-debug contributors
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
import javax.tools.*;

public class LcJavaDaemon {
    static class AbortError extends Error {
        AbortError() {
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

        static LcJavaDaemon daemon;

        static void reset(int lineCount, List<?> breakpoints) {
            mode = MODE_CONTINUE;
            depth = 0;
            targetDepth = 0;
            userLineCount = lineCount;
            setBreakpoints(breakpoints);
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

        public static boolean shouldStop(int line) {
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
        "import java.math.*;\n";
    private static final int HEADER_LINES = 3;

    private final BufferedReader protoIn;
    private final PrintStream protoOut;
    private final PrintStream protoErr;
    private final boolean timingEnabled;
    private final JavaCompiler compiler;
    private final StandardJavaFileManager stdFileManager;
    private final Map<String, List<JavaFileObject>> jrtListCache = new HashMap<>();

    private ByteArrayOutputStream stdoutCapture;
    private boolean daemonQuitting = false;
    private Map<String, Object> pendingStart = null;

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

    void onPause(int line, String funcName, Map<String, Object> rawLocals) {
        Map<String, Object> summarizedLocals = new LinkedHashMap<>();
        for (Map.Entry<String, Object> e : rawLocals.entrySet()) {
            summarizedLocals.put(e.getKey(), Summarizer.summarize(e.getValue()));
        }

        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("event", "stopped");
        ev.put("line", line);
        ev.put("function", funcName);
        ev.put("locals", summarizedLocals);
        ev.put("stdout", getCapturedStdout());
        emit(ev);

        while (true) {
            String raw;
            try {
                raw = protoIn.readLine();
            } catch (IOException e) {
                daemonQuitting = true;
                throw new AbortError();
            }
            if (raw == null) {
                daemonQuitting = true;
                throw new AbortError();
            }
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
                    res.put("result", Summarizer.summarize(val));
                } catch (Exception e) {
                    res.put("error", e.getClass().getSimpleName() + ": " + e.getMessage());
                }
                emit(res);
            } else if ("quit".equals(cmd)) {
                daemonQuitting = true;
                throw new AbortError();
            } else if ("start".equals(cmd)) {
                pendingStart = msg;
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
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("event", "exited");
        ev.put("returnValue", returnValue);
        ev.put("stdout", stdout);
        ev.put("error", error);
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

        String fullSource = HEADER + normalized;

        // 1. Instrument user source via jdk.compiler AST parser
        long t0 = System.nanoTime();
        String instrumented;
        StringBuilder diagBuf = new StringBuilder();
        try {
            instrumented = instrumentSource(fullSource, diagBuf);
            if (instrumented == null) {
                emitExited(null, "", "CompileError: " + diagBuf.toString().trim());
                return;
            }
        } catch (Exception e) {
            emitExited(null, "", "InstrumentError: " + e.getMessage());
            return;
        }
        long t1 = System.nanoTime();

        // 2. Compile instrumented source in-memory
        diagBuf.setLength(0);
        Map<String, byte[]> compiledClasses = compileInMemory("Solution", instrumented, diagBuf);
        if (compiledClasses == null) {
            emitExited(null, "", "CompileError:\n" + diagBuf.toString().trim());
            return;
        }
        long t2 = System.nanoTime();
        if (timingEnabled) {
            protoErr.printf("[timing] instrument=%.1fms compile=%.1fms%n", (t1 - t0) / 1e6, (t2 - t1) / 1e6);
            protoErr.flush();
        }

        // 3. Load Solution class in fresh child ClassLoader
        InMemoryClassLoader loader = new InMemoryClassLoader(compiledClasses, LcJavaDaemon.class.getClassLoader());
        Class<?> solutionClass;
        try {
            solutionClass = loader.loadClass("Solution");
        } catch (ClassNotFoundException e) {
            emitExited(null, "", "ClassNotFoundException: Solution");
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
            targetMethod = findMethod(solutionClass, methodName, paramsMeta.size());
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
        stdoutCapture = new ByteArrayOutputStream();
        PrintStream capturePs = new PrintStream(stdoutCapture, true, StandardCharsets.UTF_8);
        PrintStream oldOut = System.out;
        PrintStream oldErr = System.err;
        System.setOut(capturePs);
        System.setErr(capturePs);

        Object returnVal = null;
        String errorStr = null;
        boolean aborted = false;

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
            } else {
                errorStr = formatThrowable(cause != null ? cause : ite);
            }
        } catch (AbortError e) {
            aborted = true;
        } catch (Throwable t) {
            errorStr = formatThrowable(t);
        } finally {
            capturePs.flush();
            System.setOut(oldOut);
            System.setErr(oldErr);
        }

        if (!aborted || pendingStart == null) {
            emitExited(returnVal, stdoutCapture.toString(StandardCharsets.UTF_8), errorStr);
        }
    }

    private String formatThrowable(Throwable t) {
        StringWriter sw = new StringWriter();
        t.printStackTrace(new PrintWriter(sw));
        return sw.toString();
    }

    private Method findMethod(Class<?> cls, String name, int paramCount) {
        for (Method m : cls.getDeclaredMethods()) {
            if (m.getName().equals(name) && m.getParameterCount() == paramCount) {
                return m;
            }
        }
        for (Method m : cls.getMethods()) {
            if (m.getName().equals(name) && m.getParameterCount() == paramCount) {
                return m;
            }
        }
        return null;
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
            "-g:none",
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
                    diagOut.append(d.getMessage(null)).append("\n");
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

        while (!daemon.daemonQuitting) {
            Map<String, Object> msg;
            if (daemon.pendingStart != null) {
                msg = daemon.pendingStart;
                daemon.pendingStart = null;
            } else {
                String raw = protoIn.readLine();
                if (raw == null) break;
                raw = raw.trim();
                if (raw.isEmpty()) continue;
                try {
                    Object parsed = Json.parse(raw);
                    if (!(parsed instanceof Map)) {
                        daemon.emitError("Expected JSON object");
                        continue;
                    }
                    @SuppressWarnings("unchecked")
                    Map<String, Object> m = (Map<String, Object>) parsed;
                    msg = m;
                } catch (Exception e) {
                    daemon.emitError("Invalid JSON: " + e.getMessage());
                    continue;
                }
            }

            String cmd = asString(msg.get("cmd"));
            if ("start".equals(cmd)) {
                try {
                    daemon.runSession(msg);
                } catch (Throwable t) {
                    daemon.emitExited(null, "", t.getClass().getSimpleName() + ": " + t.getMessage());
                }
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
                out.append("{ LcJavaDaemon.Dbg.enter(").append(quoteJava(methodName)).append("); try ");
                rewriteBlock(body, methodName, params, out);
                out.append(" finally { LcJavaDaemon.Dbg.exit(); } }");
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

        private void emitStep(int line, String fn, List<String> scopeVars, StringBuilder out) {
            out.append("if (LcJavaDaemon.Dbg.shouldStop(").append(line).append(")) LcJavaDaemon.Dbg.pause(")
               .append(line).append(", ").append(quoteJava(fn));
            for (String v : scopeVars) {
                out.append(", ").append(quoteJava(v)).append(", ").append(v);
            }
            out.append("); ");
        }

        private void rewriteBlock(BlockTree block, String fn, List<String> outerVars, StringBuilder out) {
            out.append("{\n");
            List<String> vars = new ArrayList<>(outerVars);
            Set<String> declaredUninit = new HashSet<>();
            for (StatementTree stmt : block.getStatements()) {
                if (!(stmt instanceof BlockTree) && !(stmt instanceof EmptyStatementTree) && !(stmt instanceof ClassTree)) {
                    emitStep(userLine(stmt), fn, vars, out);
                }
                rewriteStatement(stmt, fn, vars, declaredUninit, out);
                out.append("\n");
            }
            out.append("}");
        }

        private void rewriteAsBlock(StatementTree stmt, String fn, List<String> vars, StringBuilder out) {
            if (stmt instanceof BlockTree) {
                rewriteBlock((BlockTree) stmt, fn, vars, out);
            } else {
                out.append("{ ");
                if (!(stmt instanceof EmptyStatementTree) && !(stmt instanceof ClassTree)) {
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
                                out.append("\n");
                            }
                        }
                    }
                    out.append("}");
                }
            } else {
                int s0 = (int) sp.getStartPosition(cu, stmt);
                int s1 = (int) sp.getEndPosition(cu, stmt);
                out.append(src, s0, s1);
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

        private static Object toJsonFriendly(Object v) {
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

        static Object summarize(Object val) {
            return summarize(val, 0, Collections.newSetFromMap(new IdentityHashMap<>()));
        }

        private static Object summarize(Object val, int depth, Set<Object> seen) {
            if (val == null || val instanceof Boolean || val instanceof Number) {
                return val;
            }
            if (val instanceof Character) {
                return String.valueOf(val);
            }
            if (val instanceof String) {
                String s = (String) val;
                return s.length() > 256 ? s.substring(0, 256) + "..." : s;
            }
            if (val instanceof TreeNode) {
                TreeNode tn = (TreeNode) val;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("$type", "TreeNode");
                m.put("val", tn.val);
                m.put("tree", serializeTree(tn, MAX_NODES));
                return m;
            }
            if (val instanceof ListNode) {
                ListNode ln = (ListNode) val;
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("$type", "ListNode");
                m.put("val", ln.val);
                m.put("list", serializeList(ln, MAX_NODES));
                return m;
            }
            if (depth >= MAX_DEPTH) {
                String r = safeToString(val);
                return r.length() > 120 ? r.substring(0, 120) + "..." : r;
            }
            if (seen.contains(val)) {
                return "<cycle>";
            }

            if (val.getClass().isArray()) {
                seen.add(val);
                try {
                    int len = Array.getLength(val);
                    int n = Math.min(len, MAX_ITEMS);
                    List<Object> items = new ArrayList<>(n + 1);
                    for (int i = 0; i < n; i++) {
                        items.add(summarize(Array.get(val, i), depth + 1, seen));
                    }
                    if (len > MAX_ITEMS) {
                        items.add("... (" + (len - MAX_ITEMS) + " more)");
                    }
                    return items;
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof List<?>) {
                seen.add(val);
                try {
                    List<?> list = (List<?>) val;
                    int n = Math.min(list.size(), MAX_ITEMS);
                    List<Object> items = new ArrayList<>(n + 1);
                    for (int i = 0; i < n; i++) {
                        items.add(summarize(list.get(i), depth + 1, seen));
                    }
                    if (list.size() > MAX_ITEMS) {
                        items.add("... (" + (list.size() - MAX_ITEMS) + " more)");
                    }
                    return items;
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof Set<?>) {
                seen.add(val);
                try {
                    Set<?> set = (Set<?>) val;
                    List<Object> items = new ArrayList<>();
                    int i = 0;
                    for (Object x : set) {
                        if (i >= MAX_ITEMS) {
                            items.add("... (" + (set.size() - MAX_ITEMS) + " more)");
                            break;
                        }
                        items.add(summarize(x, depth + 1, seen));
                        i++;
                    }
                    Map<String, Object> m = new LinkedHashMap<>();
                    m.put("$type", "set");
                    m.put("items", items);
                    return m;
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof Map<?, ?>) {
                seen.add(val);
                try {
                    Map<?, ?> map = (Map<?, ?>) val;
                    Map<String, Object> out = new LinkedHashMap<>();
                    int i = 0;
                    for (Map.Entry<?, ?> e : map.entrySet()) {
                        if (i >= MAX_ITEMS) {
                            out.put("...", "(" + (map.size() - MAX_ITEMS) + " more)");
                            break;
                        }
                        out.put(String.valueOf(e.getKey()), summarize(e.getValue(), depth + 1, seen));
                        i++;
                    }
                    return out;
                } finally {
                    seen.remove(val);
                }
            }

            if (val instanceof Collection<?>) {
                seen.add(val);
                try {
                    Collection<?> col = (Collection<?>) val;
                    List<Object> items = new ArrayList<>();
                    int i = 0;
                    for (Object x : col) {
                        if (i >= MAX_ITEMS) {
                            items.add("... (" + (col.size() - MAX_ITEMS) + " more)");
                            break;
                        }
                        items.add(summarize(x, depth + 1, seen));
                        i++;
                    }
                    return items;
                } finally {
                    seen.remove(val);
                }
            }

            String r = safeToString(val);
            return r.length() > 160 ? r.substring(0, 160) + "..." : r;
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
                    } else {
                        v = narrowLong(toLong(v) + toLong(r));
                    }
                } else if (match("-")) {
                    Object r = parseMul();
                    if (isFloat(v) || isFloat(r)) {
                        v = toDouble(v) - toDouble(r);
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
                    v = (isFloat(v) || isFloat(r)) ? (toDouble(v) * toDouble(r)) : narrowLong(toLong(v) * toLong(r));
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
