import java.lang.reflect.*;
import java.util.*;
import java.util.function.*;

final class GuestSupport {
    interface Decoder {
        Object decode(String type, String raw) throws Exception;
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
                Constructor<?> ctor = Arrays.stream(type.getConstructors())
                    .filter(item -> item.getParameterCount() == args.length).findFirst().orElseThrow();
                instance = ctor.newInstance(args);
                results.add(null);
            } else {
                String name = (String) call.get("method");
                Method method = Arrays.stream(type.getMethods())
                    .filter(item -> item.getName().equals(name) && item.getParameterCount() == args.length)
                    .findFirst().orElseThrow(() -> new NoSuchMethodException(name));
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

    @SuppressWarnings("unchecked")
    Object track(Object value, Object preview) {
        if (preview instanceof Map<?, ?> map && map.get("len") instanceof Number len) {
            Object data = map.get("entries") != null ? map.get("entries") : map.get("items");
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
