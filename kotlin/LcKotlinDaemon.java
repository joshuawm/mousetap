// SPDX-License-Identifier: Apache-2.0
// Resident Kotlin debug daemon for LeetCode problems (in-process K2JVMCompiler + source instrumentation).
// Protocol: line-delimited JSON over stdin/stdout.
// Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
// Events:   ready, stopped, evalResult, exited, error.

import java.io.*;
import java.lang.reflect.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;
import org.jetbrains.kotlin.lexer.KotlinLexer;
import org.jetbrains.kotlin.lexer.KtTokens;

public class LcKotlinDaemon {
    static final BufferedReader IN = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    static final PrintStream PROTO_OUT = System.out;

    // --- Minimal JSON parser/serializer (zero external deps) ---
    static String jsonStr(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    @SuppressWarnings("unchecked")
    static String toJson(Object v) {
        if (v == null) return "null";
        if (v instanceof Boolean || v instanceof Number) return v.toString();
        if (v instanceof String) return jsonStr((String) v);
        if (v instanceof Map) {
            StringBuilder sb = new StringBuilder("{");
            boolean first = true;
            for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                if (!first) sb.append(',');
                first = false;
                sb.append(jsonStr(String.valueOf(e.getKey()))).append(':').append(toJson(e.getValue()));
            }
            return sb.append('}').toString();
        }
        if (v instanceof Collection) {
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (Object item : (Collection<?>) v) {
                if (!first) sb.append(',');
                first = false;
                sb.append(toJson(item));
            }
            return sb.append(']').toString();
        }
        if (v.getClass().isArray()) {
            StringBuilder sb = new StringBuilder("[");
            int len = Array.getLength(v);
            for (int i = 0; i < len; i++) {
                if (i > 0) sb.append(',');
                sb.append(toJson(Array.get(v, i)));
            }
            return sb.append(']').toString();
        }
        return jsonStr(String.valueOf(v));
    }

    static void emit(Map<String, Object> obj) {
        PROTO_OUT.println(toJson(obj));
        PROTO_OUT.flush();
    }

    static final class JsonParser {
        final String s;
        int i = 0;
        JsonParser(String s) { this.s = s; }
        void ws() { while (i < s.length() && s.charAt(i) <= ' ') i++; }
        Object parse() {
            ws();
            if (i >= s.length()) return null;
            char c = s.charAt(i);
            if (c == '{') return parseObj();
            if (c == '[') return parseArr();
            if (c == '"') return parseStr();
            if (c == 't') { i += 4; return Boolean.TRUE; }
            if (c == 'f') { i += 5; return Boolean.FALSE; }
            if (c == 'n') { i += 4; return null; }
            return parseNum();
        }
        Map<String, Object> parseObj() {
            Map<String, Object> m = new LinkedHashMap<>();
            i++; ws();
            if (i < s.length() && s.charAt(i) == '}') { i++; return m; }
            while (i < s.length()) {
                ws(); String k = parseStr(); ws(); i++; // ':'
                m.put(k, parse()); ws();
                if (i < s.length() && s.charAt(i) == ',') { i++; continue; }
                if (i < s.length() && s.charAt(i) == '}') { i++; break; }
                break;
            }
            return m;
        }
        List<Object> parseArr() {
            List<Object> a = new ArrayList<>();
            i++; ws();
            if (i < s.length() && s.charAt(i) == ']') { i++; return a; }
            while (i < s.length()) {
                a.add(parse()); ws();
                if (i < s.length() && s.charAt(i) == ',') { i++; continue; }
                if (i < s.length() && s.charAt(i) == ']') { i++; break; }
                break;
            }
            return a;
        }
        String parseStr() {
            i++; // '"'
            StringBuilder sb = new StringBuilder();
            while (i < s.length()) {
                char c = s.charAt(i++);
                if (c == '"') break;
                if (c == '\\' && i < s.length()) {
                    char e = s.charAt(i++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                            i += 4; break;
                        default: sb.append(e);
                    }
                } else sb.append(c);
            }
            return sb.toString();
        }
        Number parseNum() {
            int st = i;
            boolean dbl = false;
            while (i < s.length()) {
                char c = s.charAt(i);
                if (c == '.' || c == 'e' || c == 'E') dbl = true;
                if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') i++;
                else break;
            }
            String num = s.substring(st, i);
            return dbl ? Double.parseDouble(num) : Long.parseLong(num);
        }
    }

    // --- Runtime debug hooks called from instrumented Kotlin code ---
    public static final class AbortRun extends RuntimeException {}
    public static final class TimeLimit extends RuntimeException {}

    static Set<Integer> breakpoints = new HashSet<>();
    static String mode = "run";
    static int depth = 0;
    static int targetDepth = -1;
    static int steps = 0;
    static long startMs = 0;
    static long timeLimitMs = 15000;
    static boolean daemonQuitting = false;
    static ByteArrayOutputStream userOutBuf = new ByteArrayOutputStream();
    static int userOutCursor = 0;

    public static void enter() { depth++; }
    public static void exitFn() { if (depth > 0) depth--; }

    static String drainStdout() {
        String s = userOutBuf.toString(StandardCharsets.UTF_8);
        if (userOutCursor >= s.length()) return "";
        String d = s.substring(userOutCursor);
        userOutCursor = s.length();
        return d.length() > 65536 ? d.substring(0, 65536) : d;
    }

    static final GuestSupport pages = new GuestSupport(LcKotlinDaemon::summarizeDVal);

    public static Object summarizeDVal(Object val, int d) {
        return pages.track(val, preview(val, d));
    }

    static Object preview(Object val, int d) {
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
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "int"); m.put("v", Long.toString(((Number) val).longValue()));
            return m;
        }
        if (val instanceof Float || val instanceof Double) {
            double f = ((Number) val).doubleValue();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "float");
            m.put("v", Double.isNaN(f) ? "NaN" : Double.isInfinite(f) ? (f > 0 ? "Inf" : "-Inf") : f);
            return m;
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
            if (s.length() > 256) { m.put("v", s.substring(0, 256)); m.put("len", s.length()); m.put("trunc", true); }
            else m.put("v", s);
            return m;
        }
        if (val instanceof Map) {
            Map<?, ?> mp = (Map<?, ?>) val;
            List<Object> entries = new ArrayList<>();
            if (d < 3) {
                int n = 0;
                for (Map.Entry<?, ?> e : mp.entrySet()) {
                    if (n++ >= 32) break;
                    entries.add(Arrays.asList(summarizeDVal(e.getKey(), d + 1), summarizeDVal(e.getValue(), d + 1)));
                }
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "map"); m.put("t", val.getClass().getSimpleName()); m.put("len", mp.size()); m.put("entries", entries);
            return m;
        }
        if (val instanceof Set) {
            Set<?> st = (Set<?>) val;
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                int n = 0;
                for (Object item : st) { if (n++ >= 32) break; items.add(summarizeDVal(item, d + 1)); }
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "set"); m.put("t", val.getClass().getSimpleName()); m.put("len", st.size()); m.put("items", items);
            return m;
        }
        if (val instanceof Collection) {
            Collection<?> col = (Collection<?>) val;
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                int n = 0;
                for (Object item : col) { if (n++ >= 32) break; items.add(summarizeDVal(item, d + 1)); }
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "seq"); m.put("t", val.getClass().getSimpleName()); m.put("len", col.size()); m.put("items", items);
            return m;
        }
        if (val.getClass().isArray()) {
            int len = Array.getLength(val);
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                for (int i = 0; i < Math.min(len, 32); i++) items.add(summarizeDVal(Array.get(val, i), d + 1));
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "seq"); m.put("t", val.getClass().getComponentType().getSimpleName() + "[]"); m.put("len", len); m.put("items", items);
            return m;
        }
        String s = String.valueOf(val);
        if (s.length() > 160) s = s.substring(0, 160) + "...";
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("k", "raw"); m.put("t", val.getClass().getSimpleName()); m.put("text", s);
        return m;
    }

    public static Object summarize(Object val, int d) {
        if (val instanceof ListNode node) return LcJavaDaemon.Summarizer.serializeList(node, 1024);
        if (val instanceof TreeNode node) return LcJavaDaemon.Summarizer.serializeTree(node, 1024);
        if (val == null || val instanceof Boolean || val instanceof Number) return val;
        if (val instanceof Character) return String.valueOf(val);
        if (val instanceof String) {
            String s = (String) val;
            return s.length() > 256 ? s.substring(0, 256) + "..." : s;
        }
        if (d >= 3) return String.valueOf(val);
        if (val instanceof Map) {
            Map<String, Object> out = new LinkedHashMap<>();
            int n = 0;
            for (Map.Entry<?, ?> e : ((Map<?, ?>) val).entrySet()) {
                if (n++ >= 32) { out.put("...", "(" + ((Map<?, ?>) val).size() + " items)"); break; }
                out.put(String.valueOf(e.getKey()), summarize(e.getValue(), d + 1));
            }
            return out;
        }
        if (val instanceof Collection) {
            List<Object> out = new ArrayList<>();
            int n = 0;
            for (Object item : (Collection<?>) val) {
                if (n++ >= 32) { out.add("..."); break; }
                out.add(summarize(item, d + 1));
            }
            return out;
        }
        if (val.getClass().isArray()) {
            List<Object> out = new ArrayList<>();
            int len = Array.getLength(val);
            for (int i = 0; i < Math.min(len, 32); i++) out.add(summarize(Array.get(val, i), d + 1));
            if (len > 32) out.add("...");
            return out;
        }
        return String.valueOf(val);
    }

    static int lastLine = -1;
    static String lastFunc = "";
    static Object[] lastKv = null;

    @SuppressWarnings("unchecked")
    public static void step(int line, String func, Object... kv) {
        lastLine = line;
        lastFunc = func != null ? func : "";
        lastKv = kv;
        steps++;
        if ((steps & 0x3FF) == 0 && timeLimitMs > 0 && (System.currentTimeMillis() - startMs > timeLimitMs)) {
            throw new TimeLimit();
        }
        boolean pause = breakpoints.contains(line)
            || "stepInto".equals(mode)
            || ("stepOver".equals(mode) && depth <= targetDepth)
            || ("stepOut".equals(mode) && depth < targetDepth);
        if (!pause) return;
        pages.clear();

        Map<String, Object> locals = new LinkedHashMap<>();
        Map<String, Object> summ = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) {
            String k = String.valueOf(kv[i]);
            Object v = kv[i + 1];
            locals.put(k, v);
            summ.put(k, summarizeDVal(v, 0));
        }
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("event", "stopped");
        ev.put("line", line);
        ev.put("function", func);
        ev.put("locals", summ);
        ev.put("stdout", drainStdout());
        emit(ev);

        try {
            while (true) {
                String raw = IN.readLine();
                if (raw == null) { daemonQuitting = true; throw new AbortRun(); }
                raw = raw.trim();
                if (raw.isEmpty()) continue;
                Map<String, Object> cmsg = (Map<String, Object>) new JsonParser(raw).parse();
                if (cmsg.get("breakpoints") instanceof List) {
                    breakpoints = new HashSet<>();
                    for (Object b : (List<?>) cmsg.get("breakpoints"))
                        breakpoints.add(((Number) b).intValue());
                }
                String cmd = String.valueOf(cmsg.get("cmd"));
                switch (cmd) {
                    case "setBreakpoints": break;
                    case "continue": mode = "run"; targetDepth = -1; return;
                    case "stepInto": mode = "stepInto"; targetDepth = depth; return;
                    case "stepOver": mode = "stepOver"; targetDepth = depth; return;
                    case "stepOut": mode = "stepOut"; targetDepth = depth; return;
                    case "expand": emit(pages.expand(cmsg, value -> Collections.emptyIterator())); break;
                    case "eval": {
                        String expr = String.valueOf(cmsg.get("expr")).trim();
                        Map<String, Object> res = new LinkedHashMap<>();
                        res.put("event", "evalResult");
                        if (locals.containsKey(expr)) res.put("value", summarizeDVal(locals.get(expr), 0));
                        else res.put("error", "Identifier not in scope: " + expr);
                        emit(res);
                        break;
                    }
                    case "stop":
                    case "quit": throw new AbortRun();
                    default: {
                        Map<String, Object> err = new LinkedHashMap<>();
                        err.put("event", "error");
                        err.put("message", "Unknown command while paused: " + cmd);
                        emit(err);
                    }
                }
            }
        } catch (IOException e) {
            daemonQuitting = true;
            throw new AbortRun();
        }
    }

    static String[] codeLines(String source) {
        KotlinLexer lexer = new KotlinLexer();
        lexer.start(source);
        char[] masked = source.toCharArray();
        int quotes = 0;
        while (lexer.getTokenType() != null) {
            var token = lexer.getTokenType();
            if (token == KtTokens.OPEN_QUOTE) quotes++;
            if (quotes > 0 || token == KtTokens.CHARACTER_LITERAL || KtTokens.COMMENTS.contains(token)) {
                for (int pos = lexer.getTokenStart(); pos < lexer.getTokenEnd(); pos++)
                    if (masked[pos] != '\n') masked[pos] = ' ';
            }
            if (token == KtTokens.CLOSING_QUOTE && quotes > 0) quotes--;
            lexer.advance();
        }
        return new String(masked).split("\n", -1);
    }

    static int matchingBrace(String code, int open) {
        int depth = 0;
        for (int pos = open; pos < code.length(); pos++) {
            if (code.charAt(pos) == '{') depth++;
            if (code.charAt(pos) == '}' && --depth == 0) return pos;
        }
        return -1;
    }

    // Simple line-level Kotlin instrumentor: injects LcKotlinDaemon.step(line, func, mapOf(...)) before statements in fun bodies.
    static String instrumentKotlin(String userCode) {
        String[] lines = userCode.split("\n", -1);
        String[] code = codeLines(userCode);
        StringBuilder out = new StringBuilder();
        Pattern funPat = Pattern.compile("^\\s*(?:public\\s+|private\\s+|override\\s+)?fun\\s+(\\w+)\\s*\\(([^)]*)\\)");
        Pattern valPat = Pattern.compile("^\\s*(?:val|var)\\s+(\\w+)\\b");
        Pattern forPat = Pattern.compile("^\\s*for\\s*\\(\\s*(?:\\(([^)]+)\\)|(\\w+))\\s+in\\b");

        int braceDepth = 0;
        int funBraceDepth = -1;
        String curFunc = "<top>";
        Deque<List<String>> scopes = new ArrayDeque<>();

        for (int idx = 0; idx < lines.length; idx++) {
            int lineNo = idx + 1;
            String raw = lines[idx];
            String line = code[idx];
            String trimmed = line.trim();

            Matcher fm = funPat.matcher(line);
            int open = fm.find() ? line.indexOf('{', fm.end()) : -1;
            if (open >= 0 && !line.substring(fm.end(), open).contains("=")) {
                curFunc = fm.group(1);
                List<String> params = new ArrayList<>();
                String plist = fm.group(2).trim();
                if (!plist.isEmpty()) {
                    for (String p : plist.split(",")) {
                        String[] kv = p.trim().split(":");
                        if (kv.length >= 1) {
                            String pn = kv[0].trim().replaceAll(".*\\s+", "");
                            if (!pn.isEmpty()) params.add(pn);
                        }
                    }
                }
                int close = matchingBrace(line, open);
                if (close >= 0) {
                    out.append(raw, 0, open + 1).append(" LcKotlinDaemon.enter(); try { ");
                    out.append("LcKotlinDaemon.step(").append(lineNo).append(", \"").append(curFunc).append('"');
                    for (String param : params) out.append(", \"").append(param).append("\", ").append(param);
                    out.append("); ").append(raw, open + 1, close).append(" } finally { LcKotlinDaemon.exitFn() } ");
                    out.append(raw.substring(close)).append('\n');
                    continue;
                }
                scopes.push(params);
                braceDepth++;
                funBraceDepth = braceDepth;
                out.append(raw, 0, open + 1).append(" LcKotlinDaemon.enter(); try { ").append(raw.substring(open + 1)).append('\n');
                continue;
            }

            if (funBraceDepth != -1 && braceDepth >= funBraceDepth) {
                if (trimmed.equals("}") && braceDepth == funBraceDepth) {
                    out.append("} finally { LcKotlinDaemon.exitFn() } ").append(raw).append('\n');
                    braceDepth--;
                    funBraceDepth = -1;
                    if (!scopes.isEmpty()) scopes.pop();
                    continue;
                }
                boolean isStmt = !trimmed.isEmpty() && !trimmed.startsWith("//") && !trimmed.startsWith("}") && !trimmed.startsWith("else");
                if (isStmt) {
                    List<String> vars = new ArrayList<>();
                    Set<String> seen = new HashSet<>();
                    for (List<String> sc : scopes) for (String v : sc) if (seen.add(v)) vars.add(v);
                    out.append("LcKotlinDaemon.step(").append(lineNo).append(", \"").append(curFunc).append('"');
                    for (String v : vars) {
                        out.append(", \"").append(v).append("\", ").append(v);
                    }
                    out.append("); ");
                }

                // Track braces & scopes
                int opens = 0, closes = 0;
                for (int ci = 0; ci < line.length(); ci++) {
                    if (line.charAt(ci) == '{') opens++;
                    else if (line.charAt(ci) == '}') closes++;
                }
                if (opens > closes) {
                    List<String> inner = new ArrayList<>();
                    Matcher form = forPat.matcher(line);
                    if (form.find()) {
                        if (form.group(1) != null) {
                            for (String iv : form.group(1).split(",")) inner.add(iv.trim());
                        } else if (form.group(2) != null) {
                            inner.add(form.group(2).trim());
                        }
                    }
                    scopes.push(inner);
                }
                braceDepth += (opens - closes);
                if (closes > opens && scopes.size() > 1) scopes.pop();

                Matcher vm = valPat.matcher(line);
                if (vm.find() && !scopes.isEmpty()) {
                    scopes.peek().add(vm.group(1));
                }
                out.append(raw).append('\n');
            } else {
                for (int ci = 0; ci < line.length(); ci++) {
                    if (line.charAt(ci) == '{') braceDepth++;
                    else if (line.charAt(ci) == '}') braceDepth--;
                }
                out.append(raw).append('\n');
            }
        }
        return out.toString();
    }

    static Object deserializeParam(String type, String raw) {
        Object v = new JsonParser(raw).parse();
        switch (type) {
            case "ListNode": return v == null ? null : LcJavaDaemon.Harness.buildList((List<?>) v);
            case "TreeNode": return v == null ? null : LcJavaDaemon.Harness.buildTree((List<?>) v);
            case "integer": return ((Number) v).intValue();
            case "long": return ((Number) v).longValue();
            case "double": return ((Number) v).doubleValue();
            case "boolean": return (Boolean) v;
            case "string": return (String) v;
            case "integer[]": {
                List<?> l = (List<?>) v;
                int[] a = new int[l.size()];
                for (int i = 0; i < l.size(); i++) a[i] = ((Number) l.get(i)).intValue();
                return a;
            }
            case "string[]": {
                List<?> l = (List<?>) v;
                String[] a = new String[l.size()];
                for (int i = 0; i < l.size(); i++) a[i] = (String) l.get(i);
                return a;
            }
            case "integer[][]": {
                List<?> l = (List<?>) v;
                int[][] a = new int[l.size()][];
                for (int i = 0; i < l.size(); i++) {
                    List<?> r = (List<?>) l.get(i);
                    a[i] = new int[r.size()];
                    for (int j = 0; j < r.size(); j++) a[i][j] = ((Number) r.get(j)).intValue();
                }
                return a;
            }
            default: return v;
        }
    }

    static Method compilerExec;
    static Object compilerInst;
    static String compileClasspath;
    static Object pinnedEnv; // keeps KotlinCoreEnvironment.ourProjectCount >= 1 so VFS/JAR/JRT caches persist

    static void initCompiler() throws Exception {
        // Pin KotlinCoreEnvironment alive across K2JVMCompiler.exec() calls so IntelliJ VFS,
        // JAR indexes, and JDK jrt:// caches are never torn down between runs.
        try {
            Class<?> dispCls = Class.forName("com.intellij.openapi.util.Disposer");
            Object pinnedDisp = dispCls.getMethod("newDisposable", String.class).invoke(null, "lc-kotlin-pinned");
            Class<?> cfgCls = Class.forName("org.jetbrains.kotlin.config.CompilerConfiguration");
            Object cfg = cfgCls.getDeclaredConstructor().newInstance();
            Class<?> ecfCls = Class.forName("org.jetbrains.kotlin.cli.jvm.compiler.EnvironmentConfigFiles");
            Object jvmCfg = ecfCls.getField("JVM_CONFIG_FILES").get(null);
            Class<?> envCls = Class.forName("org.jetbrains.kotlin.cli.jvm.compiler.KotlinCoreEnvironment");
            pinnedEnv = envCls.getMethod("createForProduction",
                Class.forName("com.intellij.openapi.Disposable"), cfgCls, ecfCls)
                .invoke(null, pinnedDisp, cfg, jvmCfg);
        } catch (Throwable ignored) {
            // Fall back gracefully if internal API changes.
        }

        Class<?> cls = Class.forName("org.jetbrains.kotlin.cli.jvm.K2JVMCompiler");
        compilerInst = cls.getDeclaredConstructor().newInstance();
        compilerExec = cls.getMethod("exec", PrintStream.class, String[].class);

        // Only pass runtime jars (~1.8 MB) to user compilation, NOT kotlin-compiler.jar (~50 MB)!
        List<String> cpParts = new ArrayList<>();
        String fullCp = System.getProperty("java.class.path", "");
        for (String entry : fullCp.split(File.pathSeparator)) {
            if (entry.isEmpty()) continue;
            String base = Path.of(entry).getFileName().toString();
            if (base.startsWith("kotlin-compiler") || base.startsWith("trove4j") || base.startsWith("kotlinx-coroutines")) {
                continue;
            }
            cpParts.add(entry);
        }
        compileClasspath = cpParts.isEmpty() ? fullCp : String.join(File.pathSeparator, cpParts);
    }

    @SuppressWarnings("unchecked")
    public static void main(String[] args) throws Exception {
        initCompiler();
        Map<String, Object> ready = new LinkedHashMap<>();
        ready.put("event", "ready");
        emit(ready);

        GuestSupport.Compilation compilation = new GuestSupport.Compilation("lc_kt_");
        String line;
        while (!daemonQuitting && (line = IN.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            Map<String, Object> msg = (Map<String, Object>) new JsonParser(line).parse();
            String cmd = String.valueOf(msg.get("cmd"));
            if ("quit".equals(cmd)) break;
            if (!"start".equals(cmd)) {
                Map<String, Object> err = new LinkedHashMap<>();
                err.put("event", "error");
                err.put("message", "Unknown command: " + cmd);
                emit(err);
                continue;
            }

            Path outDir = compilation.output();
            String userCode = String.valueOf(msg.get("code"));
            String testCase = String.valueOf(msg.get("testCase"));
            Map<String, Object> meta = (Map<String, Object>) msg.get("metaData");
            breakpoints = new HashSet<>();
            if (msg.get("breakpoints") instanceof List) {
                for (Object b : (List<?>) msg.get("breakpoints"))
                    breakpoints.add(((Number) b).intValue());
            }

            if (!compilation.matches(userCode)) {
                Path ktFile = compilation.begin("Solution.kt", instrumentKotlin(userCode));
                ByteArrayOutputStream compErr = new ByteArrayOutputStream();
                String[] kargs = {
                    ktFile.toString(), "-cp", compileClasspath, "-d", outDir.toString(),
                    "-no-stdlib", "-no-reflect", "-jvm-target", "21",
                    "-Xno-call-assertions", "-Xno-param-assertions", "-Xno-receiver-assertions"
                };
                Object exitCode = compilerExec.invoke(compilerInst, new PrintStream(compErr, true, StandardCharsets.UTF_8), (Object) kargs);
                if (!"OK".equals(String.valueOf(exitCode))) {
                    Map<String, Object> ex = new LinkedHashMap<>();
                    ex.put("event", "exited");
                    ex.put("returnValue", null);
                    ex.put("stdout", "");
                    ex.put("error", compErr.toString(StandardCharsets.UTF_8).trim());
                    emit(ex);
                    continue;
                }
                compilation.complete(userCode);
            }
            if (Boolean.TRUE.equals(msg.get("prepareOnly"))) {
                emit(Map.of("event", "prepared"));
                continue;
            }

            mode = "run"; depth = 0; targetDepth = -1; steps = 0;
            lastLine = -1; lastFunc = ""; lastKv = null;
            startMs = System.currentTimeMillis();
            userOutBuf.reset(); userOutCursor = 0;
            PrintStream oldOut = System.out;
            System.setOut(new PrintStream(userOutBuf, true, StandardCharsets.UTF_8));

            Object retVal = null;
            String errStr = null;
            boolean aborted = false;

            try (URLClassLoader cl = new URLClassLoader(new URL[] { outDir.toUri().toURL() }, LcKotlinDaemon.class.getClassLoader())) {
                if (meta.get("design") instanceof Map<?, ?> design) {
                    retVal = GuestSupport.design(cl, design, LcKotlinDaemon::deserializeParam,
                        (type, value) -> value instanceof TreeNode || value instanceof ListNode ? summarize(value, 0)
                            : new JsonParser(toJson(value)).parse());
                } else {
                Class<?> solCls = cl.loadClass("Solution");
                Object sol = solCls.getDeclaredConstructor().newInstance();
                String fnName = String.valueOf(meta.get("name"));
                Method target = null;
                for (Method m : solCls.getDeclaredMethods()) {
                    if (m.getName().equals(fnName)) { target = m; break; }
                }
                if (target == null) throw new RuntimeException("Method not found: " + fnName);

                List<Map<String, Object>> pdefs = (List<Map<String, Object>>) meta.get("params");
                List<String> rawLines = new ArrayList<>();
                for (String rl : testCase.split("\n")) if (!rl.trim().isEmpty()) rawLines.add(rl.trim());
                Object[] invokeArgs = new Object[pdefs.size()];
                for (int pi = 0; pi < pdefs.size(); pi++) {
                    invokeArgs[pi] = deserializeParam(String.valueOf(pdefs.get(pi).get("type")), pi < rawLines.size() ? rawLines.get(pi) : "null");
                }
                Object rawRes = target.invoke(sol, invokeArgs);
                retVal = summarize(rawRes, 0);
                }
            } catch (InvocationTargetException ite) {
                Throwable cause = ite.getCause();
                if (cause instanceof AbortRun) aborted = true;
                else if (cause instanceof TimeLimit) errStr = "Time limit exceeded";
                else errStr = String.valueOf(cause);
            } catch (AbortRun ar) {
                aborted = true;
            } catch (TimeLimit tl) {
                errStr = "Time limit exceeded";
            } catch (Throwable t) {
                errStr = String.valueOf(t);
            } finally {
                System.setOut(oldOut);
            }

            if (aborted) {
                lastKv = null;
                pages.clear();
                emit(Map.of("event", "cancelled"));
                continue;
            }
            Map<String, Object> ex = new LinkedHashMap<>();
            ex.put("event", "exited");
            pages.clear();
            ex.put("returnValue", retVal);
            ex.put("stdout", drainStdout());
            ex.put("error", errStr);
            if (errStr != null && !"Time limit exceeded".equals(errStr) && lastLine >= 1) {
                ex.put("line", lastLine);
                if (lastFunc != null && !lastFunc.isEmpty()) ex.put("function", lastFunc);
                if (lastKv != null) {
                    Map<String, Object> summ = new LinkedHashMap<>();
                    for (int i = 0; i + 1 < lastKv.length; i += 2) {
                        summ.put(String.valueOf(lastKv[i]), summarizeDVal(lastKv[i + 1], 0));
                    }
                    ex.put("locals", summ);
                }
            }
            lastKv = null;
            emit(ex);
        }
    }
}
