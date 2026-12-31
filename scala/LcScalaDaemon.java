// SPDX-License-Identifier: Apache-2.0
// Resident Scala 2.13 debug daemon for LeetCode problems (in-process nsc Global + source instrumentation).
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

public class LcScalaDaemon {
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

    // --- Runtime debug hooks called from instrumented Scala code ---
    public static final class AbortRun extends RuntimeException {}
    public static final class TimeLimit extends RuntimeException {}

    static Set<Integer> breakpoints = new HashSet<>();
    static String mode = "run";
    static int depth = 0;
    static int targetDepth = -1;
    static int steps = 0;
    static long startMs = 0;
    static long timeLimitMs = getTimeLimitMs();
    static boolean daemonQuitting = false;
    static ByteArrayOutputStream userOutBuf = new ByteArrayOutputStream();
    static int userOutCursor = 0;

    static long getTimeLimitMs() {
        String env = System.getenv("LC_TIME_LIMIT");
        if (env == null || env.isEmpty()) return 15000L;
        try { return (long) (Double.parseDouble(env) * 1000.0); }
        catch (NumberFormatException e) { return 15000L; }
    }

    public static void enter() { depth++; }
    public static void exitFn() { if (depth > 0) depth--; }

    static String drainStdout() {
        String s = userOutBuf.toString(StandardCharsets.UTF_8);
        if (userOutCursor >= s.length()) return "";
        String d = s.substring(userOutCursor);
        userOutCursor = s.length();
        return d.length() > 65536 ? d.substring(0, 65536) : d;
    }

    static Object getProp(Object obj, String name) throws Exception {
        try {
            return obj.getClass().getMethod(name).invoke(obj);
        } catch (NoSuchMethodException e) {
            return obj.getClass().getField(name).get(obj);
        }
    }

    static void setProp(Object obj, String name, Class<?> paramType, Object val) throws Exception {
        try {
            obj.getClass().getMethod(name + "_$eq", paramType).invoke(obj, val);
        } catch (NoSuchMethodException e) {
            obj.getClass().getField(name).set(obj, val);
        }
    }

    static List<Object> serializeListNode(Object head, int maxNodes, Map<String, Object> preview) {
        List<Object> out = new ArrayList<>();
        Map<Object, Integer> seen = new IdentityHashMap<>();
        Object cur = head;
        while (cur != null && out.size() < maxNodes && !seen.containsKey(cur)) {
            seen.put(cur, out.size());
            try {
                Object v = getProp(cur, "x");
                out.add(preview != null ? summarize(v, 1) : summarizePlain(v, 1));
                cur = getProp(cur, "next");
            } catch (Exception error) {
                throw new IllegalArgumentException("Unreadable ListNode", error);
            }
        }
        if (cur != null && seen.containsKey(cur)) {
            if (preview != null) preview.put("cycleTo", seen.get(cur));
            else out.add("<cycle>");
        } else if (cur != null) {
            if (preview == null) throw new IllegalArgumentException("ListNode result exceeds node limit");
            preview.put("trunc", true);
        }
        return out;
    }

    static List<Object> serializeTreeNode(Object root, int maxNodes, boolean asDVal) {
        List<Object> out = new ArrayList<>();
        if (root == null) return out;
        Deque<Object> q = new ArrayDeque<>();
        Set<Object> seen = Collections.newSetFromMap(new IdentityHashMap<>());
        final Object NULL_SENTINEL = new Object();
        q.add(root);
        int count = 0;
        while (!q.isEmpty() && count < maxNodes) {
            Object cur = q.poll();
            if (cur == NULL_SENTINEL) {
                out.add(null);
            } else if (!seen.add(cur)) {
                out.add(asDVal ? dRaw("<cycle>") : "<cycle>");
            } else {
                try {
                    Object v = getProp(cur, "value");
                    out.add(asDVal ? summarize(v, 1) : summarizePlain(v, 1));
                    count++;
                    Object l = getProp(cur, "left");
                    Object r = getProp(cur, "right");
                    q.add(l == null ? NULL_SENTINEL : l);
                    q.add(r == null ? NULL_SENTINEL : r);
                } catch (Throwable t) {
                    out.add(asDVal ? dRaw(String.valueOf(cur)) : String.valueOf(cur));
                    count++;
                }
            }
        }
        if (!asDVal && q.stream().anyMatch(node -> node != NULL_SENTINEL)) {
            throw new IllegalArgumentException("TreeNode result exceeds node limit");
        }
        while (!out.isEmpty() && out.get(out.size() - 1) == null) {
            out.remove(out.size() - 1);
        }
        return out;
    }

    private static Map<String, Object> dRaw(String text) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("k", "raw"); m.put("text", text);
        return m;
    }

    static Object summarizePlain(Object val, int d) {
        if (val == null || val instanceof Boolean || val instanceof Number) return val;
        if (val instanceof Character) return String.valueOf(val);
        if (val instanceof String) return val;
        if (d >= 4) return String.valueOf(val);
        if (val instanceof scala.Option) {
            scala.Option<?> opt = (scala.Option<?>) val;
            return opt.isDefined() ? summarizePlain(opt.get(), d) : null;
        }
        if (val instanceof scala.collection.IterableOnce) {
            List<Object> out = new ArrayList<>();
            scala.collection.Iterator<?> it = ((scala.collection.IterableOnce<?>) val).iterator();
            while (it.hasNext()) out.add(summarizePlain(it.next(), d + 1));
            return out;
        }
        if (val instanceof Collection) {
            List<Object> out = new ArrayList<>();
            for (Object item : (Collection<?>) val) out.add(summarizePlain(item, d + 1));
            return out;
        }
        if (val.getClass().isArray()) {
            int len = Array.getLength(val);
            List<Object> out = new ArrayList<>(len);
            for (int i = 0; i < len; i++) out.add(summarizePlain(Array.get(val, i), d + 1));
            return out;
        }
        return String.valueOf(val);
    }

    private static Map<String, Object> dInt(long n) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("k", "int"); m.put("v", Long.toString(n));
        return m;
    }

    static final GuestSupport pages = new GuestSupport(LcScalaDaemon::summarize);

    static Iterator<?> scalaIterator(Object value) {
        if (value instanceof scala.Product tuple && value.getClass().getName().startsWith("scala.Tuple")) {
            return java.util.stream.IntStream.range(0, tuple.productArity()).mapToObj(tuple::productElement).iterator();
        }
        if (value instanceof scala.collection.Iterable<?> seq) {
            scala.collection.Iterator<?> iter = seq.iterator();
            return new Iterator<Object>() {
                public boolean hasNext() { return iter.hasNext(); }
                public Object next() {
                    Object item = iter.next();
                    if (value instanceof scala.collection.Map && item instanceof scala.Tuple2<?, ?> pair)
                        return new AbstractMap.SimpleEntry<>(pair._1(), pair._2());
                    return item;
                }
            };
        }
        return Collections.emptyIterator();
    }

    public static Object summarize(Object val, int d) {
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
            return dInt(((Number) val).longValue());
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
        String clsName = val.getClass().getName();
        if ("ListNode".equals(clsName)) {
            Map<String, Object> m = new LinkedHashMap<>();
            try {
                m.put("k", "list");
                m.put("val", summarize(getProp(val, "x"), d + 1));
                List<Object> raw = serializeListNode(val, 64, m);
                m.put("nodes", raw);
                return m;
            } catch (Throwable ignored) {}
        }
        if ("TreeNode".equals(clsName)) {
            Map<String, Object> m = new LinkedHashMap<>();
            try {
                m.put("k", "tree");
                m.put("val", summarize(getProp(val, "value"), d + 1));
                List<Object> raw = serializeTreeNode(val, 64, true);
                m.put("nodes", raw);
                return m;
            } catch (Throwable ignored) {}
        }
        if (val instanceof scala.Option) {
            scala.Option<?> opt = (scala.Option<?>) val;
            if (!opt.isDefined()) {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("k", "null"); m.put("t", "None");
                return m;
            }
            return summarize(opt.get(), d);
        }
        // Only inspect strict, reusable collections. Visiting an Iterator consumes it.
        ClassLoader loader = val.getClass().getClassLoader();
        if (val instanceof scala.collection.Iterator<?> || val instanceof scala.collection.View<?>
                || val instanceof scala.collection.immutable.LazyList<?> || val instanceof scala.collection.immutable.Stream<?>
                || (loader != null && loader != LcScalaDaemon.class.getClassLoader()
                    && (val instanceof scala.collection.IterableOnce<?> || val instanceof Collection<?> || val instanceof Map<?, ?>))) {
            return dRaw("<" + val.getClass().getSimpleName() + ">");
        }
        if (val instanceof scala.collection.Map) {
            scala.collection.Map<?, ?> sm = (scala.collection.Map<?, ?>) val;
            List<Object> entries = new ArrayList<>();
            if (d < 3) {
                scala.collection.Iterator<?> it = sm.iterator();
                int n = 0;
                while (it.hasNext() && n++ < 32) {
                    scala.Tuple2<?, ?> kv = (scala.Tuple2<?, ?>) it.next();
                    entries.add(Arrays.asList(summarize(kv._1(), d + 1), summarize(kv._2(), d + 1)));
                }
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "map"); m.put("t", val.getClass().getSimpleName()); m.put("len", sm.size()); m.put("entries", entries);
            return m;
        }
        if (val instanceof scala.collection.Set) {
            scala.collection.Set<?> ss = (scala.collection.Set<?>) val;
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                scala.collection.Iterator<?> it = ss.iterator();
                int n = 0;
                while (it.hasNext() && n++ < 32) items.add(summarize(it.next(), d + 1));
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "set"); m.put("t", val.getClass().getSimpleName()); m.put("len", ss.size()); m.put("items", items);
            return m;
        }
        if (val instanceof scala.collection.Iterable<?> seq) {
            List<Object> items = new ArrayList<>();
            int total = seq.size();
            if (d < 3) {
                scala.collection.Iterator<?> it = seq.iterator();
                while (items.size() < 32 && it.hasNext()) items.add(summarize(it.next(), d + 1));
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "seq"); m.put("t", val.getClass().getSimpleName()); m.put("len", total); m.put("items", items);
            return m;
        }
        if (val instanceof Map) {
            Map<?, ?> mp = (Map<?, ?>) val;
            List<Object> entries = new ArrayList<>();
            if (d < 3) {
                int n = 0;
                for (Map.Entry<?, ?> e : mp.entrySet()) {
                    if (n++ >= 32) break;
                    entries.add(Arrays.asList(summarize(e.getKey(), d + 1), summarize(e.getValue(), d + 1)));
                }
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "map"); m.put("t", val.getClass().getSimpleName()); m.put("len", mp.size()); m.put("entries", entries);
            return m;
        }
        if (val instanceof Collection) {
            Collection<?> col = (Collection<?>) val;
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                int n = 0;
                for (Object item : col) { if (n++ >= 32) break; items.add(summarize(item, d + 1)); }
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", val instanceof Set ? "set" : "seq"); m.put("t", val.getClass().getSimpleName()); m.put("len", col.size()); m.put("items", items);
            return m;
        }
        if (val.getClass().isArray()) {
            int len = Array.getLength(val);
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                for (int i = 0; i < Math.min(len, 32); i++) items.add(summarize(Array.get(val, i), d + 1));
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "seq"); m.put("t", val.getClass().getComponentType().getSimpleName() + "[]"); m.put("len", len); m.put("items", items);
            return m;
        }
        if (val instanceof scala.Product && clsName.startsWith("scala.Tuple")) {
            scala.Product prod = (scala.Product) val;
            int arity = prod.productArity();
            List<Object> items = new ArrayList<>();
            if (d < 3) {
                for (int i = 0; i < Math.min(arity, 32); i++) items.add(summarize(prod.productElement(i), d + 1));
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("k", "seq"); m.put("sub", "tuple"); m.put("t", "Tuple" + arity); m.put("len", arity); m.put("items", items);
            return m;
        }
        return pages.previewObject(val, d);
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

        Map<String, Object> locals = GuestSupport.frameLocals(kv);
        Map<String, Object> summ = new LinkedHashMap<>();
        locals.forEach((name, value) -> summ.put(name, summarize(value, 0)));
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
                    case "expand": emit(pages.expand(cmsg, LcScalaDaemon::scalaIterator)); break;
                    case "eval": {
                        String expr = String.valueOf(cmsg.get("expr")).trim();
                        Map<String, Object> res = new LinkedHashMap<>();
                        res.put("event", "evalResult");
                        if (locals.containsKey(expr)) {
                            res.put("result", summarize(locals.get(expr), 0));
                        } else {
                            Object dotVal = trySimpleEval(expr, locals);
                            if (dotVal != EVAL_MISS) {
                                res.put("result", summarize(dotVal, 0));
                            } else {
                                res.put("result", null);
                                res.put("error", "Identifier not in scope: " + expr);
                            }
                        }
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

    static final Object EVAL_MISS = new Object();

    static Object trySimpleEval(String expr, Map<String, Object> locals) {
        if (expr.contains(".")) {
            String[] parts = expr.split("\\.");
            Object cur = locals.get(parts[0].trim());
            if (cur == null && !locals.containsKey(parts[0].trim())) return EVAL_MISS;
            for (int i = 1; i < parts.length; i++) {
                if (cur == null) return null;
                String f = parts[i].trim();
                try {
                    cur = cur.getClass().getField(f).get(cur);
                } catch (Throwable t) {
                    try {
                        cur = cur.getClass().getMethod(f).invoke(cur);
                    } catch (Throwable t2) {
                        return EVAL_MISS;
                    }
                }
            }
            return cur;
        }
        return EVAL_MISS;
    }

    // --- Line-level Scala source instrumentor ---
    static final Pattern DEF_PAT = Pattern.compile(
        "^\\s*(?:override\\s+|private\\s+|protected\\s+|final\\s+)*def\\s+(\\w+)\\s*(?:\\[[^\\]]*\\])?\\s*\\(([^)]*)\\)(?:\\s*\\([^)]*\\))?(?:\\s*:\\s*[^=]+)?\\s*=\\s*\\{"
    );
    static final Pattern VAL_PAT = Pattern.compile("^\\s*(?:val|var)\\s+(\\w+)\\b");
    static final Pattern TUPLE_VAL_PAT = Pattern.compile("^\\s*(?:val|var)\\s+\\(([^)]+)\\)\\s*=");
    static final Pattern FOR_PAT = Pattern.compile("^\\s*for\\s*\\(\\s*(?:\\(([^)]+)\\)|(\\w+))\\s*<-");

    static String instrumentScala(String userCode) {
        String[] lines = userCode.split("\n", -1);
        StringBuilder out = new StringBuilder();

        int braceDepth = 0;
        int fnBraceDepth = -1;
        String curFunc = "<top>";
        Deque<List<String>> scopes = new ArrayDeque<>();
        boolean prevCont = false;

        for (int idx = 0; idx < lines.length; idx++) {
            int lineNo = idx + 1;
            String raw = lines[idx];
            String trimmed = raw.trim();

            Matcher dm = DEF_PAT.matcher(raw);
            if (fnBraceDepth == -1 && dm.find()) {
                curFunc = dm.group(1);
                List<String> params = new ArrayList<>();
                String plist = dm.group(2).trim();
                if (!plist.isEmpty()) {
                    for (String p : plist.split(",")) {
                        String[] kv = p.trim().split(":");
                        if (kv.length >= 1) {
                            String pn = kv[0].trim().replaceAll(".*\\s+", "");
                            if (!pn.isEmpty()) params.add(pn);
                        }
                    }
                }
                if (braceDepth > 0) params.add("this");
                scopes.push(params);
                int open = raw.indexOf('{');
                braceDepth++;
                fnBraceDepth = braceDepth;
                out.append(raw, 0, open + 1)
                   .append(" LcScalaDaemon.enter(); try { ")
                   .append(raw.substring(open + 1))
                   .append('\n');
                prevCont = false;
                continue;
            }

            if (fnBraceDepth != -1 && braceDepth >= fnBraceDepth) {
                if (trimmed.equals("}") && braceDepth == fnBraceDepth) {
                    out.append("} finally { LcScalaDaemon.exitFn() } }\n");
                    braceDepth--;
                    fnBraceDepth = -1;
                    if (!scopes.isEmpty()) scopes.pop();
                    prevCont = false;
                    continue;
                }

                boolean skipPrefix = trimmed.isEmpty()
                    || prevCont
                    || trimmed.startsWith("//")
                    || trimmed.startsWith("/*")
                    || trimmed.startsWith("*")
                    || trimmed.startsWith("}")
                    || trimmed.startsWith(")")
                    || trimmed.startsWith("]")
                    || trimmed.startsWith(".")
                    || trimmed.startsWith("+")
                    || trimmed.startsWith("-")
                    || trimmed.startsWith("&&")
                    || trimmed.startsWith("||")
                    || trimmed.startsWith("=>")
                    || trimmed.startsWith("else")
                    || trimmed.startsWith("catch")
                    || trimmed.startsWith("finally")
                    || trimmed.startsWith("case ")
                    || trimmed.startsWith("import ")
                    || trimmed.startsWith("class ")
                    || trimmed.startsWith("object ")
                    || trimmed.startsWith("trait ")
                    || trimmed.startsWith("type ")
                    || trimmed.startsWith("def ");

                if (!skipPrefix) {
                    List<String> vars = new ArrayList<>();
                    Set<String> seen = new HashSet<>();
                    for (List<String> sc : scopes) {
                        for (String v : sc) {
                            if (seen.add(v)) vars.add(v);
                        }
                    }
                    out.append("LcScalaDaemon.step(").append(lineNo).append(", \"").append(curFunc).append('"');
                    for (String v : vars) {
                        out.append(", \"").append(v).append("\", ").append(v);
                    }
                    out.append("); ");
                }

                int opens = 0, closes = 0;
                boolean inStr = false;
                for (int ci = 0; ci < raw.length(); ci++) {
                    char c = raw.charAt(ci);
                    if (c == '"' && (ci == 0 || raw.charAt(ci - 1) != '\\')) {
                        inStr = !inStr;
                    } else if (!inStr) {
                        if (c == '/' && ci + 1 < raw.length() && raw.charAt(ci + 1) == '/') break;
                        if (c == '{') opens++;
                        else if (c == '}') closes++;
                    }
                }
                if (opens > closes) {
                    List<String> inner = new ArrayList<>();
                    Matcher form = FOR_PAT.matcher(raw);
                    if (form.find()) {
                        if (form.group(1) != null) {
                            for (String iv : form.group(1).split(",")) {
                                String t = iv.trim();
                                if (!t.isEmpty() && !"_".equals(t)) inner.add(t);
                            }
                        } else if (form.group(2) != null) {
                            String t = form.group(2).trim();
                            if (!t.isEmpty() && !"_".equals(t)) inner.add(t);
                        }
                    }
                    scopes.push(inner);
                }
                braceDepth += (opens - closes);
                if (closes > opens && scopes.size() > 1) scopes.pop();

                if (!scopes.isEmpty()) {
                    Matcher tvm = TUPLE_VAL_PAT.matcher(raw);
                    if (tvm.find()) {
                        for (String tv : tvm.group(1).split(",")) {
                            String t = tv.trim();
                            if (!t.isEmpty() && !"_".equals(t)) scopes.peek().add(t);
                        }
                    } else {
                        Matcher vm = VAL_PAT.matcher(raw);
                        if (vm.find()) {
                            String v = vm.group(1);
                            if (!"_".equals(v)) scopes.peek().add(v);
                        }
                    }
                }

                String noComment = stripLineComment(trimmed);
                prevCont = noComment.endsWith(".")
                    || noComment.endsWith(",")
                    || noComment.endsWith("(")
                    || noComment.endsWith("=>")
                    || noComment.endsWith("=");

                out.append(raw).append('\n');
            } else {
                for (int ci = 0; ci < raw.length(); ci++) {
                    char c = raw.charAt(ci);
                    if (c == '{') braceDepth++;
                    else if (c == '}') braceDepth--;
                }
                out.append(raw).append('\n');
                prevCont = false;
            }
        }
        return out.toString();
    }

    static String stripLineComment(String s) {
        boolean inStr = false;
        for (int i = 0; i + 1 < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' && (i == 0 || s.charAt(i - 1) != '\\')) inStr = !inStr;
            else if (!inStr && c == '/' && s.charAt(i + 1) == '/') return s.substring(0, i).trim();
        }
        return s;
    }

    // --- Deserialization ---
    static Object deserializeParam(String type, String raw, ClassLoader cl) throws Exception {
        Object v = new JsonParser(raw).parse();
        return convertValue(type, v, cl);
    }

    @SuppressWarnings("unchecked")
    static Object convertValue(String type, Object v, ClassLoader cl) throws Exception {
        if (v == null) return null;
        switch (type) {
            case "integer": return ((Number) v).intValue();
            case "long": return ((Number) v).longValue();
            case "double": return ((Number) v).doubleValue();
            case "boolean": return (Boolean) v;
            case "string": return (String) v;
            case "character": {
                String s = String.valueOf(v);
                return s.isEmpty() ? '\0' : s.charAt(0);
            }
            case "integer[]": {
                List<?> l = (List<?>) v;
                int[] a = new int[l.size()];
                for (int i = 0; i < l.size(); i++) a[i] = ((Number) l.get(i)).intValue();
                return a;
            }
            case "long[]": {
                List<?> l = (List<?>) v;
                long[] a = new long[l.size()];
                for (int i = 0; i < l.size(); i++) a[i] = ((Number) l.get(i)).longValue();
                return a;
            }
            case "double[]": {
                List<?> l = (List<?>) v;
                double[] a = new double[l.size()];
                for (int i = 0; i < l.size(); i++) a[i] = ((Number) l.get(i)).doubleValue();
                return a;
            }
            case "string[]": {
                List<?> l = (List<?>) v;
                String[] a = new String[l.size()];
                for (int i = 0; i < l.size(); i++) a[i] = (String) l.get(i);
                return a;
            }
            case "character[]": {
                List<?> l = (List<?>) v;
                char[] a = new char[l.size()];
                for (int i = 0; i < l.size(); i++) {
                    String s = String.valueOf(l.get(i));
                    a[i] = s.isEmpty() ? '\0' : s.charAt(0);
                }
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
            case "string[][]": {
                List<?> l = (List<?>) v;
                String[][] a = new String[l.size()][];
                for (int i = 0; i < l.size(); i++) {
                    List<?> r = (List<?>) l.get(i);
                    a[i] = new String[r.size()];
                    for (int j = 0; j < r.size(); j++) a[i][j] = (String) r.get(j);
                }
                return a;
            }
            case "character[][]": {
                List<?> l = (List<?>) v;
                char[][] a = new char[l.size()][];
                for (int i = 0; i < l.size(); i++) {
                    List<?> r = (List<?>) l.get(i);
                    a[i] = new char[r.size()];
                    for (int j = 0; j < r.size(); j++) {
                        String s = String.valueOf(r.get(j));
                        a[i][j] = s.isEmpty() ? '\0' : s.charAt(0);
                    }
                }
                return a;
            }
            case "list<integer>": {
                List<?> l = (List<?>) v;
                List<Object> items = new ArrayList<>(l.size());
                for (Object x : l) items.add(((Number) x).intValue());
                return toScalaList(items);
            }
            case "list<string>": {
                List<?> l = (List<?>) v;
                List<Object> items = new ArrayList<>(l.size());
                for (Object x : l) items.add(String.valueOf(x));
                return toScalaList(items);
            }
            case "list<list<integer>>": {
                List<?> l = (List<?>) v;
                List<Object> outer = new ArrayList<>(l.size());
                for (Object row : l) {
                    List<?> r = (List<?>) row;
                    List<Object> inner = new ArrayList<>(r.size());
                    for (Object x : r) inner.add(((Number) x).intValue());
                    outer.add(toScalaList(inner));
                }
                return toScalaList(outer);
            }
            case "ListNode":
                return buildListNode((List<?>) v, cl);
            case "TreeNode":
                return buildTreeNode((List<?>) v, cl);
            case "ListNode[]": {
                List<?> l = (List<?>) v;
                Class<?> lnCls = cl.loadClass("ListNode");
                Object arr = Array.newInstance(lnCls, l.size());
                for (int i = 0; i < l.size(); i++) {
                    Array.set(arr, i, buildListNode((List<?>) l.get(i), cl));
                }
                return arr;
            }
            default:
                return v;
        }
    }

    @SuppressWarnings({"unchecked", "rawtypes"})
    static scala.collection.immutable.List<Object> toScalaList(List<Object> items) {
        scala.collection.immutable.List<Object> res = (scala.collection.immutable.List) scala.collection.immutable.Nil$.MODULE$;
        for (int i = items.size() - 1; i >= 0; i--) {
            res = new scala.collection.immutable.$colon$colon<>(items.get(i), res);
        }
        return res;
    }

    static Object buildListNode(List<?> arr, ClassLoader cl) throws Exception {
        if (arr == null || arr.isEmpty()) return null;
        Class<?> cls = cl.loadClass("ListNode");
        Constructor<?> ctor = cls.getConstructor(int.class, cls);
        Object next = null;
        for (int i = arr.size() - 1; i >= 0; i--) {
            int val = ((Number) arr.get(i)).intValue();
            next = ctor.newInstance(val, next);
        }
        return next;
    }

    static Object buildTreeNode(List<?> arr, ClassLoader cl) throws Exception {
        if (arr == null || arr.isEmpty() || arr.get(0) == null) return null;
        Class<?> cls = cl.loadClass("TreeNode");
        Constructor<?> ctor = cls.getConstructor(int.class, cls, cls);
        Object root = ctor.newInstance(((Number) arr.get(0)).intValue(), null, null);
        Deque<Object> q = new ArrayDeque<>();
        q.add(root);
        int i = 1;
        while (!q.isEmpty() && i < arr.size()) {
            Object cur = q.poll();
            if (i < arr.size() && arr.get(i) != null) {
                Object ln = ctor.newInstance(((Number) arr.get(i)).intValue(), null, null);
                setProp(cur, "left", cls, ln);
                q.add(ln);
            }
            i++;
            if (i < arr.size() && arr.get(i) != null) {
                Object rn = ctor.newInstance(((Number) arr.get(i)).intValue(), null, null);
                setProp(cur, "right", cls, rn);
                q.add(rn);
            }
            i++;
        }
        return root;
    }

    // --- In-process Scala 2.13 compiler ---
    static String compileClasspath;

    static void initCompiler() {
        List<String> cpParts = new ArrayList<>();
        String fullCp = System.getProperty("java.class.path", "");
        for (String entry : fullCp.split(File.pathSeparator)) {
            if (entry.isEmpty()) continue;
            if (entry.endsWith("*")) {
                File dir = new File(entry.substring(0, entry.length() - 1));
                File[] jars = dir.listFiles((d, name) -> name.endsWith(".jar"));
                if (jars != null) {
                    for (File jar : jars) {
                        String name = jar.getName();
                        if (name.startsWith("scala-compiler") || name.startsWith("scala-reflect")) continue;
                        cpParts.add(jar.getAbsolutePath());
                    }
                }
                continue;
            }
            String base = Path.of(entry).getFileName().toString();
            if (base.startsWith("scala-compiler") || base.startsWith("scala-reflect")) {
                continue;
            }
            cpParts.add(entry);
        }
        compileClasspath = cpParts.isEmpty() ? fullCp : String.join(File.pathSeparator, cpParts);
    }

    static String compileScalaFile(Path scalaFile, Path outDir) {
        ByteArrayOutputStream compErr = new ByteArrayOutputStream();
        PrintWriter errWriter = new PrintWriter(new OutputStreamWriter(compErr, StandardCharsets.UTF_8), true);
        scala.tools.nsc.Settings settings = new scala.tools.nsc.Settings();
        settings.usejavacp().value_$eq(false);
        settings.classpath().value_$eq(compileClasspath);
        settings.outdir().value_$eq(outDir.toString());
        scala.tools.nsc.reporters.ConsoleReporter reporter =
            new scala.tools.nsc.reporters.ConsoleReporter(
                settings,
                new BufferedReader(new StringReader("")),
                errWriter
            );
        scala.tools.nsc.Global global = new scala.tools.nsc.Global(settings, reporter);
        scala.tools.nsc.Global.Run run = global.new Run();
        @SuppressWarnings({"unchecked", "rawtypes"})
        scala.collection.immutable.List<String> files =
            new scala.collection.immutable.$colon$colon<String>(
                scalaFile.toString(),
                (scala.collection.immutable.List) scala.collection.immutable.Nil$.MODULE$
            );
        run.compile(files);
        reporter.flush();
        errWriter.flush();
        if (reporter.hasErrors()) {
            String msg = compErr.toString(StandardCharsets.UTF_8).trim();
            return msg.isEmpty() ? "Scala compilation failed" : msg;
        }
        return null;
    }

    static Object serializeReturn(String retType, Object rawRes) {
        if ("void".equals(retType) || rawRes == null) return null;
        if ("ListNode".equals(retType) || "ListNode".equals(rawRes.getClass().getName())) {
            return serializeListNode(rawRes, 100000, null);
        }
        if ("TreeNode".equals(retType) || "TreeNode".equals(rawRes.getClass().getName())) {
            return serializeTreeNode(rawRes, 100000, false);
        }
        return summarizePlain(rawRes, 0);
    }

    @SuppressWarnings("unchecked")
    static Object runUserCode(ClassLoader loader, Map<String, Object> meta, String testCase) throws Exception {
        if (meta.get("design") instanceof Map<?, ?> design) {
            return GuestSupport.design(loader, design, (type, raw) -> deserializeParam(type, raw, loader),
                LcScalaDaemon::serializeReturn);
        }
        Object receiver;
        Class<?> solution;
        try {
            solution = loader.loadClass("Solution$");
            receiver = solution.getField("MODULE$").get(null);
        } catch (ClassNotFoundException missingObject) {
            solution = loader.loadClass("Solution");
            receiver = solution.getDeclaredConstructor().newInstance();
        }
        String name = String.valueOf(meta.get("name"));
        List<Map<String, Object>> params = (List<Map<String, Object>>) meta.get("params");
        if (params == null) params = Collections.emptyList();
        Method target = null;
        for (Method method : solution.getDeclaredMethods()) {
            if (!method.getName().equals(name)) continue;
            if (target == null) target = method;
            if (method.getParameterCount() == params.size()) {
                target = method;
                break;
            }
        }
        if (target == null) throw new RuntimeException("Method not found: " + name);
        List<String> lines = testCase.lines().map(String::trim).filter(line -> !line.isEmpty()).toList();
        Object[] args = new Object[params.size()];
        for (int index = 0; index < args.length; index++) {
            args[index] = deserializeParam(String.valueOf(params.get(index).get("type")),
                index < lines.size() ? lines.get(index) : "null", loader);
        }
        String returns = meta.get("return") instanceof Map<?, ?> result ? String.valueOf(result.get("type")) : "";
        return serializeReturn(returns, target.invoke(receiver, args));
    }

    @SuppressWarnings("unchecked")
    public static void main(String[] args) throws Exception {
        initCompiler();
        Map<String, Object> ready = new LinkedHashMap<>();
        ready.put("event", "ready");
        emit(ready);

        GuestSupport.Compilation compilation = new GuestSupport.Compilation("lc_sc_");
        String line;
        while (!daemonQuitting && (line = IN.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            Map<String, Object> msg;
            try {
                msg = (Map<String, Object>) new JsonParser(line).parse();
            } catch (Throwable t) {
                Map<String, Object> err = new LinkedHashMap<>();
                err.put("event", "error");
                err.put("message", "Invalid JSON: " + t.getMessage());
                emit(err);
                continue;
            }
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
                for (Object b : (List<?>) msg.get("breakpoints")) {
                    breakpoints.add(((Number) b).intValue());
                }
            }

            if (!compilation.matches(userCode)) {
                Path scalaFile = compilation.begin("Solution.scala", instrumentScala(userCode));
                String compError = compileScalaFile(scalaFile, outDir);
                if (compError != null) {
                    Map<String, Object> ex = new LinkedHashMap<>();
                    ex.put("event", "exited");
                    ex.put("returnValue", null);
                    ex.put("stdout", "");
                    ex.put("error", compError);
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
            PrintStream userPrint = new PrintStream(userOutBuf, true, StandardCharsets.UTF_8);
            System.setOut(userPrint);

            Object retVal = null;
            String errStr = null;
            boolean aborted = false;

            try (URLClassLoader cl = new URLClassLoader(new URL[] { outDir.toUri().toURL() }, LcScalaDaemon.class.getClassLoader())) {
                retVal = scala.Console.withOut(userPrint, new scala.runtime.AbstractFunction0<Object>() {
                    @Override
                    public Object apply() {
                        try {
                            return runUserCode(cl, meta, testCase);
                        } catch (Exception failure) {
                            Throwable cause = failure instanceof InvocationTargetException ? failure.getCause() : failure;
                            if (cause instanceof RuntimeException runtime) throw runtime;
                            if (cause instanceof Error error) throw error;
                            throw new RuntimeException(cause);
                        }
                    }
                });
            } catch (AbortRun ar) {
                aborted = true;
            } catch (TimeLimit tl) {
                errStr = "Time limit exceeded";
            } catch (Throwable t) {
                errStr = String.valueOf(t);
            } finally {
                pages.clear();
                System.setOut(oldOut);
            }

            if (aborted) {
                lastKv = null;
                emit(Map.of("event", "cancelled"));
                continue;
            }
            Map<String, Object> ex = new LinkedHashMap<>();
            ex.put("event", "exited");
            ex.put("returnValue", retVal);
            ex.put("stdout", drainStdout());
            ex.put("error", errStr);
            if (errStr != null && !"Time limit exceeded".equals(errStr) && lastLine >= 1) {
                ex.put("line", lastLine);
                if (lastFunc != null && !lastFunc.isEmpty()) ex.put("function", lastFunc);
                if (lastKv != null) {
                    Map<String, Object> summ = new LinkedHashMap<>();
                    GuestSupport.frameLocals(lastKv).forEach((name, value) -> summ.put(name, summarize(value, 0)));
                    ex.put("locals", summ);
                }
            }
            lastKv = null;
            emit(ex);
        }
    }
}
