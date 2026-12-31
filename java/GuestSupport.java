import java.lang.reflect.*;
import java.nio.file.*;
import java.util.*;
import java.util.function.*;

final class GuestSupport {
    static Map<String, Object> frameLocals(Object[] pairs) {
        Map<String, Object> locals = new LinkedHashMap<>();
        for (int index = 0; index + 1 < pairs.length; index += 2) {
            String name = String.valueOf(pairs[index]);
            Object value = pairs[index + 1];
            if (!name.equals("this")) {
                locals.put(name, value);
                continue;
            }
            Class<?> owner = value.getClass();
            boolean singleton = owner.getName().endsWith("$");
            for (Field field : owner.getDeclaredFields()) {
                if (field.isSynthetic() || field.getName().contains("$")) continue;
                if (Modifier.isStatic(field.getModifiers()) && !singleton) continue;
                try {
                    if (field.trySetAccessible()) locals.put("this." + field.getName(), field.get(value));
                } catch (IllegalAccessException ignored) {}
            }
        }
        return locals;
    }

    static final class Compilation {
        private final Path directory;
        private String source;

        Compilation(String prefix) throws java.io.IOException {
            directory = Files.createTempDirectory(prefix);
        }

        Path output() {
            return directory.resolve("classes");
        }

        boolean matches(String code) {
            return code.equals(source);
        }

        Path begin(String filename, String instrumented) throws java.io.IOException {
            source = null;
            if (Files.exists(output())) {
                try (var paths = Files.walk(output())) {
                    for (Path path : paths.sorted(Comparator.reverseOrder()).toList()) Files.delete(path);
                }
            }
            Files.createDirectories(output());
            return Files.writeString(directory.resolve(filename), instrumented);
        }

        void complete(String code) {
            source = code;
        }
    }

    interface Decoder {
        Object decode(String type, String raw) throws Exception;
    }

    private static final Map<Class<?>, Class<?>> BOXED = Map.of(
        boolean.class, Boolean.class, byte.class, Byte.class, char.class, Character.class,
        short.class, Short.class, int.class, Integer.class, long.class, Long.class,
        float.class, Float.class, double.class, Double.class);

    private static boolean accepts(Executable member, Object[] args) {
        if (member.isSynthetic() || member.getParameterCount() != args.length) return false;
        Class<?>[] types = member.getParameterTypes();
        for (int index = 0; index < args.length; index++) {
            Class<?> type = types[index];
            if (args[index] == null ? type.isPrimitive() : !BOXED.getOrDefault(type, type).isInstance(args[index]))
                return false;
        }
        return true;
    }

    private static boolean moreSpecific(Executable candidate, Executable other) {
        Class<?>[] left = candidate.getParameterTypes();
        Class<?>[] right = other.getParameterTypes();
        boolean stricter = false;
        for (int index = 0; index < left.length; index++) {
            if (left[index] == right[index]) continue;
            Class<?> actual = BOXED.getOrDefault(left[index], left[index]);
            Class<?> fallback = BOXED.getOrDefault(right[index], right[index]);
            if (!fallback.isAssignableFrom(actual) || (actual == fallback && !left[index].isPrimitive()))
                return false;
            stricter = true;
        }
        return stricter;
    }

    private static <Member extends Executable> Member resolve(Member[] members, String name, Object[] args)
            throws NoSuchMethodException {
        List<Member> matches = Arrays.stream(members)
            .filter(member -> member.getName().equals(name) && accepts(member, args)).toList();
        if (matches.isEmpty()) throw new NoSuchMethodException("No matching overload for " + name);
        List<Member> best = matches.stream().filter(member ->
            matches.stream().noneMatch(other -> moreSpecific(other, member))).toList();
        if (best.size() != 1) throw new NoSuchMethodException("Ambiguous overload for " + name);
        return best.get(0);
    }

    @SuppressWarnings("unchecked")
    static Object design(ClassLoader loader, Map<?, ?> plan, Decoder decode,
                         BiFunction<String, Object, Object> encode) throws Exception {
        Class<?> type = loader.loadClass((String) plan.get("className"));
        Object instance = null;
        List<Object> results = new ArrayList<>();
        for (Map<?, ?> call : (List<Map<?, ?>>) plan.get("calls")) {
            List<Map<?, ?>> params = (List<Map<?, ?>>) call.get("args");
            Object[] args = new Object[params.size()];
            for (int index = 0; index < args.length; index++) {
                Map<?, ?> param = params.get(index);
                args[index] = decode.decode((String) param.get("type"), (String) param.get("raw"));
            }
            if (Boolean.TRUE.equals(call.get("ctor"))) {
                Constructor<?> ctor = resolve(type.getConstructors(), type.getName(), args);
                instance = ctor.newInstance(args);
                results.add(null);
            } else {
                String name = (String) call.get("method");
                Method method = resolve(type.getMethods(), name, args);
                Object value = method.invoke(instance, args);
                String returns = (String) call.get("returns");
                results.add("void".equals(returns) ? null : encode.apply(returns, value));
            }
        }
        return results;
    }

    private record Page(Object value, String kind, int length) {}
    private final Map<Integer, Page> refs = new HashMap<>();
    private int nextRef;
    private final BiFunction<Object, Integer, Object> summarize;

    GuestSupport(BiFunction<Object, Integer, Object> summarize) {
        this.summarize = summarize;
    }

    void clear() { refs.clear(); }

    Object previewObject(Object value, int depth) {
        Class<?> cls = value.getClass();
        if (cls.getClassLoader() != null && cls.getClassLoader() != GuestSupport.class.getClassLoader()) {
            return previewFields(value, depth, 0, 32);
        }
        String text = value instanceof Enum<?> e ? e.name() : "<" + cls.getSimpleName() + ">";
        if (value instanceof StringBuilder || value instanceof StringBuffer || cls == java.math.BigInteger.class
                || cls == java.math.BigDecimal.class) {
            text = value.toString();
            if (text.length() > 160) text = text.substring(0, 160) + "...";
        }
        return Map.of("k", "raw", "t", cls.getSimpleName(), "text", text);
    }

    private Map<String, Object> previewFields(Object value, int depth, int start, int count) {
        Class<?> type = value.getClass();
        String name = type.getSimpleName();
        if (name.isEmpty()) name = type.getName();
        List<Object> fields = new ArrayList<>();
        int total = 0;
        for (Field field : type.getDeclaredFields()) {
            if (Modifier.isStatic(field.getModifiers()) || field.isSynthetic()) continue;
            if (total++ < start || depth >= 3 || fields.size() >= count) continue;
            Object child;
            try {
                field.setAccessible(true);
                child = summarize.apply(field.get(value), depth + 1);
            } catch (ReflectiveOperationException | RuntimeException error) {
                child = Map.of("k", "unavail");
            }
            fields.add(List.of(field.getName(), child));
        }
        return new LinkedHashMap<>(Map.of("k", "struct", "t", name, "len", total, "fields", fields));
    }

    @SuppressWarnings("unchecked")
    Object track(Object value, Object preview) {
        // An unwrapped Option already registered its payload. Keep that reference.
        if (preview instanceof Map<?, ?> map && !map.containsKey("ref") && map.get("len") instanceof Number len) {
            Object data = map.get("entries") != null ? map.get("entries") : map.get("items");
            if (data == null) data = map.get("fields");
            if (data instanceof List<?> list && list.size() < len.intValue()) {
                refs.put(++nextRef, new Page(value, (String) map.get("k"), len.intValue()));
                ((Map<String, Object>) map).put("ref", nextRef);
            }
        }
        return preview;
    }

    Map<String, Object> expand(Map<String, Object> command, Function<Object, Iterator<?>> extra) {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("event", "expandResult");
        result.put("reqId", command.get("reqId"));
        result.put("ref", command.get("ref"));
        try {
            Page page = refs.get(((Number) command.get("ref")).intValue());
            if (page == null) throw new IllegalArgumentException("Invalid ref");
            Object value = page.value();
            int start = Math.max(0, ((Number) command.getOrDefault("start", 0)).intValue());
            int count = Math.max(1, Math.min(128, ((Number) command.getOrDefault("count", 32)).intValue()));
            if (page.kind().equals("struct")) {
                result.put("value", previewFields(value, 0, start, count));
                return result;
            }
            String field = page.kind().equals("map") ? "entries" : "items";
            List<Object> items = new ArrayList<>();
            if (value.getClass().isArray()) {
                for (int index = start; index < Array.getLength(value) && items.size() < count; index++)
                    items.add(summarize.apply(Array.get(value, index), 1));
            } else {
                Iterator<?> iter = value instanceof Map<?, ?> map ? map.entrySet().iterator()
                    : value instanceof Iterable<?> seq ? seq.iterator() : extra.apply(value);
                for (int index = 0; index < start && iter.hasNext(); index++) iter.next();
                while (items.size() < count && iter.hasNext()) {
                    Object item = iter.next();
                    if (field.equals("entries") && item instanceof Map.Entry<?, ?> pair)
                        items.add(List.of(summarize.apply(pair.getKey(), 1), summarize.apply(pair.getValue(), 1)));
                    else items.add(summarize.apply(item, 1));
                }
            }
            result.put("value", Map.of("k", page.kind(), "len", page.length(), field, items));
        } catch (RuntimeException error) {
            result.put("error", error.toString());
        }
        return result;
    }
}
