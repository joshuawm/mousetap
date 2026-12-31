# SPDX-License-Identifier: Apache-2.0
# Resident Elixir debug daemon for LeetCode problems (AST instrumentation + Code.eval_string).
# Protocol: line-delimited JSON over stdin/stdout.
# Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
# Events:   ready, stopped, evalResult, exited, error.

Code.compiler_options(ignore_module_conflict: true)

unless Code.ensure_loaded?(ListNode) do
  defmodule ListNode do
    defstruct val: 0, next: nil
  end
end

unless Code.ensure_loaded?(TreeNode) do
  defmodule TreeNode do
    defstruct val: 0, left: nil, right: nil
  end
end

defmodule LcJson do
  @has_otp_json Code.ensure_loaded?(:json) and function_exported?(:json, :decode, 1)

  def decode(bin) when is_binary(bin) do
    if @has_otp_json do
      try do
        {:ok, normalize_nulls(:json.decode(bin))}
      rescue
        e -> {:error, Exception.message(e)}
      end
    else
      try do
        {val, rest} = dec(bin)
        if ws(rest) == "", do: {:ok, val}, else: {:error, "trailing bytes"}
      rescue
        e -> {:error, Exception.message(e)}
      end
    end
  end

  defp normalize_nulls(:null), do: nil
  defp normalize_nulls(values) when is_list(values), do: Enum.map(values, &normalize_nulls/1)
  defp normalize_nulls(fields) when is_map(fields) do
    Map.new(fields, fn {key, value} -> {key, normalize_nulls(value)} end)
  end
  defp normalize_nulls(value), do: value

  def encode(term) do
    if @has_otp_json do
      term |> to_json_safe() |> :json.encode() |> IO.iodata_to_binary()
    else
      term |> to_json_safe() |> enc() |> IO.iodata_to_binary()
    end
  end

  defp to_json_safe(nil), do: :null
  defp to_json_safe(:null), do: :null
  defp to_json_safe(b) when is_boolean(b), do: b
  defp to_json_safe(n) when is_integer(n) or is_float(n), do: n
  defp to_json_safe(s) when is_binary(s), do: s
  defp to_json_safe(a) when is_atom(a), do: Atom.to_string(a)
  defp to_json_safe(l) when is_list(l), do: Enum.map(l, &to_json_safe/1)
  defp to_json_safe(m) when is_map(m) do
    Map.new(m, fn {k, v} -> {to_string_key(k), to_json_safe(v)} end)
  end
  defp to_json_safe(t) when is_tuple(t), do: t |> Tuple.to_list() |> Enum.map(&to_json_safe/1)
  defp to_json_safe(other), do: inspect(other)

  defp to_string_key(k) when is_binary(k), do: k
  defp to_string_key(k) when is_atom(k), do: Atom.to_string(k)
  defp to_string_key(k) when is_integer(k), do: Integer.to_string(k)
  defp to_string_key(k), do: inspect(k)

  defp ws(<<c, rest::binary>>) when c in [?\s, ?\t, ?\n, ?\r], do: ws(rest)
  defp ws(rest), do: rest

  defp dec(bin) do
    case ws(bin) do
      <<?{, rest::binary>> -> dec_obj(ws(rest), %{})
      <<?[, rest::binary>> -> dec_arr(ws(rest), [])
      <<?", rest::binary>> -> dec_str(rest, [])
      <<"true", rest::binary>> -> {true, rest}
      <<"false", rest::binary>> -> {false, rest}
      <<"null", rest::binary>> -> {nil, rest}
      other -> dec_num(other)
    end
  end

  defp dec_obj(<<?}, rest::binary>>, acc), do: {acc, rest}
  defp dec_obj(bin, acc) do
    <<?", r1::binary>> = ws(bin)
    {k, r2} = dec_str(r1, [])
    <<?:, r3::binary>> = ws(r2)
    {v, r4} = dec(r3)
    acc1 = Map.put(acc, k, v)
    case ws(r4) do
      <<?,, r5::binary>> -> dec_obj(ws(r5), acc1)
      <<?}, r5::binary>> -> {acc1, r5}
    end
  end

  defp dec_arr(<<?], rest::binary>>, acc), do: {Enum.reverse(acc), rest}
  defp dec_arr(bin, acc) do
    {v, r1} = dec(bin)
    acc1 = [v | acc]
    case ws(r1) do
      <<?,, r2::binary>> -> dec_arr(ws(r2), acc1)
      <<?], r2::binary>> -> {Enum.reverse(acc1), r2}
    end
  end

  defp dec_str(<<?", rest::binary>>, acc), do: {acc |> Enum.reverse() |> IO.iodata_to_binary(), rest}
  defp dec_str(<<?\\, esc, rest::binary>>, acc) do
    case esc do
      ?" -> dec_str(rest, [?" | acc])
      ?\\ -> dec_str(rest, [?\\ | acc])
      ?/ -> dec_str(rest, [?/ | acc])
      ?n -> dec_str(rest, [?\n | acc])
      ?r -> dec_str(rest, [?\r | acc])
      ?t -> dec_str(rest, [?\t | acc])
      ?b -> dec_str(rest, [?\b | acc])
      ?f -> dec_str(rest, [?\f | acc])
      ?u ->
        <<hex::binary-size(4), r1::binary>> = rest
        cp = String.to_integer(hex, 16)
        dec_str(r1, [<<cp::utf8>> | acc])
      _ -> dec_str(rest, [esc | acc])
    end
  end
  defp dec_str(<<c, rest::binary>>, acc), do: dec_str(rest, [c | acc])

  defp dec_num(bin) do
    {bytes, rest} = take_num(bin, [])
    str = bytes |> Enum.reverse() |> IO.iodata_to_binary()
    val =
      if String.contains?(str, [".", "e", "E"]) do
        s = if String.contains?(str, "."), do: str, else: String.replace(str, ~r/[eE]/, ".0\\0", global: false)
        String.to_float(s)
      else
        String.to_integer(str)
      end
    {val, rest}
  end

  defp take_num(<<c, rest::binary>>, acc) when c in ?0..?9 or c in [?-, ?+, ?., ?e, ?E],
    do: take_num(rest, [c | acc])
  defp take_num(rest, acc), do: {acc, rest}

  defp enc(nil), do: "null"
  defp enc(:null), do: "null"
  defp enc(true), do: "true"
  defp enc(false), do: "false"
  defp enc(i) when is_integer(i), do: Integer.to_string(i)
  defp enc(f) when is_float(f), do: Float.to_string(f)
  defp enc(s) when is_binary(s), do: [?", enc_str(s), ?"]
  defp enc(l) when is_list(l), do: [?[, Enum.intersperse(Enum.map(l, &enc/1), ?,), ?]]
  defp enc(m) when is_map(m) do
    pairs = Enum.map(m, fn {k, v} -> [?", enc_str(to_string(k)), ?:, enc(v)] end)
    [?{, Enum.intersperse(pairs, ?,), ?}]
  end

  defp enc_str(<<>>), do: []
  defp enc_str(<<?", r::binary>>), do: ["\\\"" | enc_str(r)]
  defp enc_str(<<?\\, r::binary>>), do: ["\\\\" | enc_str(r)]
  defp enc_str(<<?\n, r::binary>>), do: ["\\n" | enc_str(r)]
  defp enc_str(<<?\r, r::binary>>), do: ["\\r" | enc_str(r)]
  defp enc_str(<<?\t, r::binary>>), do: ["\\t" | enc_str(r)]
  defp enc_str(<<c, r::binary>>) when c < 32 do
    [:io_lib.format("\\u~4.16.0b", [c]) | enc_str(r)]
  end
  defp enc_str(<<c, r::binary>>), do: [c | enc_str(r)]
end

defmodule LcDbg do
  def enter do
    case Process.get(:lc_dbg) do
      nil -> :ok
      st -> Process.put(:lc_dbg, %{st | depth: st.depth + 1})
    end
    :ok
  end

  def exit_fn do
    case Process.get(:lc_dbg) do
      nil -> :ok
      st -> Process.put(:lc_dbg, %{st | depth: max(0, st.depth - 1)})
    end
    :ok
  end

  def step(line, func_name, bindings) do
    case Process.get(:lc_dbg) do
      nil ->
        :ok

      st ->
        steps = st.steps + 1
        if Bitwise.band(steps, 1023) == 0 and st.time_limit_ms > 0 do
          if System.monotonic_time(:millisecond) - st.start_ms > st.time_limit_ms do
            throw(:lc_time_limit)
          end
        end

        st = %{st | steps: steps, last_line: line, last_func: func_name, last_bindings: bindings}
        Process.put(:lc_dbg, st)

        should_pause =
          MapSet.member?(st.bps, line) or
            st.mode == :step_into or
            (st.mode == :step_over and st.depth <= st.target_depth) or
            (st.mode == :step_out and st.depth < st.target_depth)

        if should_pause do
          Process.put(:lc_refs, %{})
          locals = bindings_to_locals(bindings)
          stdout = drain_stdout(st.io_pid, st.out_cursor)
          new_cursor = st.out_cursor + byte_size(stdout)
          st = %{st | out_cursor: new_cursor}
          Process.put(:lc_dbg, st)

          send(st.daemon_pid, {:emit, self(), %{
            "event" => "stopped",
            "line" => line,
            "function" => func_name,
            "locals" => locals,
            "stdout" => stdout
          }})

          pause_loop(st, bindings)
        end

        :ok
    end
  end

  defp pause_loop(st, bindings) do
    send(st.daemon_pid, {:need_cmd, self()})

    receive do
      {:cmd, cmd_map} ->
        st =
          case Map.get(cmd_map, "breakpoints") do
            bps when is_list(bps) ->
              %{st | bps: MapSet.new(bps, &trunc_int/1)}
            _ ->
              st
          end

        case Map.get(cmd_map, "cmd") do
          "continue" ->
            Process.put(:lc_dbg, %{st | mode: :run, target_depth: -1})
            :ok

          "stepInto" ->
            Process.put(:lc_dbg, %{st | mode: :step_into, target_depth: st.depth})
            :ok

          "stepOver" ->
            Process.put(:lc_dbg, %{st | mode: :step_over, target_depth: st.depth})
            :ok

          "stepOut" ->
            Process.put(:lc_dbg, %{st | mode: :step_out, target_depth: st.depth})
            :ok

          "expand" ->
            send(st.daemon_pid, {:emit, self(), expand_value(cmd_map)})
            pause_loop(st, bindings)

          "eval" ->
            expr = cmd_map |> Map.get("expr", "") |> to_string() |> String.trim()
            ev_res = eval_expr(expr, bindings)
            send(st.daemon_pid, {:emit, self(), ev_res})
            pause_loop(st, bindings)

          command when command in ["stop", "quit"] ->
            throw(:lc_abort_run)

          "daemon_quit" ->
            throw(:lc_daemon_quit)

          other ->
            send(st.daemon_pid, {:emit, self(), %{
              "event" => "error",
              "message" => "Unknown command while paused: #{inspect(other)}"
            }})
            pause_loop(st, bindings)
        end
    end
  end

  defp eval_expr("", _bindings) do
    %{"event" => "evalResult", "result" => nil, "error" => "Empty expression"}
  end

  defp eval_expr(expr, bindings) do
    try do
      {val, _} = Code.eval_string(expr, bindings, file: "eval.exs")
      %{"event" => "evalResult", "result" => summarize_dval(val, 0)}
    rescue
      e ->
        %{"event" => "evalResult", "result" => nil, "error" => Exception.message(e)}
    catch
      kind, reason ->
        %{"event" => "evalResult", "result" => nil, "error" => "#{kind}: #{inspect(reason)}"}
    end
  end

  def bindings_to_locals(bindings) do
    Enum.reduce(bindings, %{}, fn {k, v}, acc ->
      ks = Atom.to_string(k)
      if String.starts_with?(ks, "_") do
        acc
      else
        Map.put(acc, ks, summarize_dval(v, 0))
      end
    end)
  end

  def drain_stdout(io_pid, cursor) do
    {_in_buf, out_buf} = StringIO.contents(io_pid)
    len = byte_size(out_buf)
    if cursor >= len do
      ""
    else
      delta = binary_part(out_buf, cursor, len - cursor)
      if byte_size(delta) > 65536, do: binary_part(delta, 0, 65536), else: delta
    end
  end

  defp track_value(preview, values) do
    if length(preview["items"] || preview["entries"] || preview["fields"]) < preview["len"] do
      ref = System.unique_integer([:positive, :monotonic])
      Process.put(:lc_refs, Map.put(Process.get(:lc_refs, %{}), ref, {preview["k"], values}))
      Map.put(preview, "ref", ref)
    else
      preview
    end
  end

  defp expand_value(cmd) do
    reply = %{"event" => "expandResult", "reqId" => cmd["reqId"], "ref" => cmd["ref"]}
    start = max(0, cmd["start"] || 0)
    count = min(128, max(1, cmd["count"] || 32))
    case Map.get(Process.get(:lc_refs, %{}), cmd["ref"]) do
      nil -> Map.put(reply, "error", "Invalid ref")
      {kind, values} ->
        slice = Enum.slice(values, start, count)
        page = case kind do
          "map" -> %{"entries" => Enum.map(slice, fn {key, value} -> [summarize_dval(key, 1), summarize_dval(value, 1)] end)}
          "struct" -> %{"fields" => Enum.map(slice, fn {key, value} -> [Atom.to_string(key), summarize_dval(value, 1)] end)}
          _ -> %{"items" => Enum.map(slice, &summarize_dval(&1, 1))}
        end
        Map.put(reply, "value", Map.merge(page, %{"k" => kind, "len" => length(values)}))
    end
  end

  def summarize_dval(nil, _), do: %{"k" => "null", "t" => "nil"}
  def summarize_dval(b, _) when is_boolean(b), do: %{"k" => "bool", "v" => b}
  def summarize_dval(i, _) when is_integer(i), do: %{"k" => "int", "v" => Integer.to_string(i)}
  def summarize_dval(f, _) when is_float(f), do: %{"k" => "float", "v" => f}
  def summarize_dval(s, _) when is_binary(s) do
    if String.length(s) > 256 do
      %{"k" => "str", "v" => String.slice(s, 0, 256), "len" => String.length(s), "trunc" => true}
    else
      %{"k" => "str", "v" => s}
    end
  end
  def summarize_dval(a, _) when is_atom(a), do: %{"k" => "raw", "t" => "atom", "text" => ":" <> Atom.to_string(a)}
  def summarize_dval(%{__struct__: ListNode} = head, _) do
    preview = serialize_list(head, 65)
    nodes = Enum.take(preview, 64) |> Enum.map(&summarize_dval(&1, 1))
    %{"k" => "list", "val" => summarize_dval(head.val, 1), "nodes" => nodes, "trunc" => length(preview) > 64}
  end
  def summarize_dval(%{__struct__: TreeNode} = root, _) do
    nodes = serialize_tree(root, 64) |> Enum.map(fn nil -> nil; x -> summarize_dval(x, 1) end)
    %{"k" => "tree", "val" => summarize_dval(root.val, 1), "nodes" => nodes}
  end
  def summarize_dval(l, d) when is_list(l) do
    items = if d < 3, do: Enum.take(l, 32) |> Enum.map(&summarize_dval(&1, d + 1)), else: []
    track_value(%{"k" => "seq", "t" => "List", "len" => length(l), "items" => items}, l)
  end
  def summarize_dval(%MapSet{} = set, d) do
    lst = MapSet.to_list(set)
    items = if d < 3, do: Enum.take(lst, 32) |> Enum.map(&summarize_dval(&1, d + 1)), else: []
    track_value(%{"k" => "set", "t" => "MapSet", "len" => MapSet.size(set), "items" => items}, lst)
  end
  def summarize_dval(%{__struct__: mod} = st, d) do
    members = st |> Map.from_struct() |> Map.to_list()
    fields = if d < 3 do
      members |> Enum.take(32) |> Enum.map(fn {k, v} -> [Atom.to_string(k), summarize_dval(v, d + 1)] end)
    else
      []
    end
    track_value(%{"k" => "struct", "t" => inspect(mod), "len" => length(members), "fields" => fields}, members)
  end
  def summarize_dval(m, d) when is_map(m) do
    pairs = Map.to_list(m)
    entries = if d < 3 do
      Enum.take(pairs, 32) |> Enum.map(fn {k, v} -> [summarize_dval(k, d + 1), summarize_dval(v, d + 1)] end)
    else
      []
    end
    track_value(%{"k" => "map", "t" => "Map", "len" => map_size(m), "entries" => entries}, pairs)
  end
  def summarize_dval(t, d) when is_tuple(t) do
    lst = Tuple.to_list(t)
    items = if d < 3, do: Enum.take(lst, 32) |> Enum.map(&summarize_dval(&1, d + 1)), else: []
    track_value(%{"k" => "seq", "sub" => "tuple", "t" => "Tuple", "len" => length(lst), "items" => items}, lst)
  end
  def summarize_dval(other, _) do
    s = inspect(other)
    text = if String.length(s) > 160, do: String.slice(s, 0, 160) <> "...", else: s
    %{"k" => "raw", "text" => text}
  end

  def summarize(nil, _), do: nil
  def summarize(b, _) when is_boolean(b), do: b
  def summarize(i, _) when is_integer(i), do: i
  def summarize(f, _) when is_float(f), do: f
  def summarize(s, _) when is_binary(s) do
    if String.length(s) > 256, do: String.slice(s, 0, 256) <> "...", else: s
  end
  def summarize(a, _) when is_atom(a), do: ":" <> Atom.to_string(a)
  def summarize(%{__struct__: ListNode} = head, _) do
    %{
      "$type" => "ListNode",
      "val" => summarize(head.val, 1),
      "list" => serialize_list(head, 64)
    }
  end
  def summarize(%{__struct__: TreeNode} = root, _) do
    %{
      "$type" => "TreeNode",
      "val" => summarize(root.val, 1),
      "tree" => serialize_tree(root, 64)
    }
  end
  def summarize(val, d) when d >= 3 do
    s = inspect(val)
    if String.length(s) > 120, do: String.slice(s, 0, 120) <> "...", else: s
  end
  def summarize(l, d) when is_list(l) do
    {head, tail} = Enum.split(l, 32)
    items = Enum.map(head, &summarize(&1, d + 1))
    if tail == [], do: items, else: items ++ ["..."]
  end
  def summarize(%MapSet{} = set, d) do
    set |> MapSet.to_list() |> summarize(d)
  end
  def summarize(%{__struct__: mod} = st, _d) do
    s = inspect(st)
    if String.length(s) > 120, do: "#{inspect(mod)}...", else: s
  end
  def summarize(m, d) when is_map(m) do
    total = map_size(m)
    entries = Enum.take(m, 32)
    out = Map.new(entries, fn {k, v} -> {to_string_key(k), summarize(v, d + 1)} end)
    if total > 32, do: Map.put(out, "...", "(#{total} items)"), else: out
  end
  def summarize(t, d) when is_tuple(t) do
    t |> Tuple.to_list() |> summarize(d)
  end
  def summarize(other, _) do
    s = inspect(other)
    if String.length(s) > 120, do: String.slice(s, 0, 120) <> "...", else: s
  end

  defp to_string_key(k) when is_binary(k), do: k
  defp to_string_key(k) when is_atom(k), do: Atom.to_string(k)
  defp to_string_key(k) when is_integer(k), do: Integer.to_string(k)
  defp to_string_key(k), do: inspect(k)

  def serialize_list(head, max_nodes \\ 64) do
    budget = if max_nodes == :result, do: {:result, 100_000}, else: max_nodes
    do_serialize_list(head, budget, [])
  end

  defp do_serialize_list(nil, _max, acc), do: Enum.reverse(acc)
  defp do_serialize_list(_node, 0, acc), do: Enum.reverse(acc)
  defp do_serialize_list(_, {:result, 0}, _), do: raise("ListNode result exceeds node limit")
  defp do_serialize_list(%{val: v, next: nxt}, {:result, remaining}, acc) do
    do_serialize_list(nxt, {:result, remaining - 1}, [v | acc])
  end
  defp do_serialize_list(%{val: v, next: nxt}, max, acc) do
    do_serialize_list(nxt, max - 1, [summarize(v, 1) | acc])
  end
  defp do_serialize_list(_, _max, acc), do: Enum.reverse(acc)

  def serialize_tree(nil, _max_nodes), do: []
  def serialize_tree(root, max_nodes) do
    q = :queue.from_list([root])
    bfs_tree(q, max_nodes, 0, []) |> Enum.drop_while(&is_nil/1) |> Enum.reverse()
  end

  defp bfs_tree(_q, max_nodes, count, acc) when is_integer(max_nodes) and count >= max_nodes, do: acc
  defp bfs_tree(q, max_nodes, count, acc) do
    case :queue.out(q) do
      {:empty, _} -> acc
      {{:value, nil}, q1} -> bfs_tree(q1, max_nodes, count, [nil | acc])
      _ when count >= 100_000 -> raise "TreeNode result exceeds node limit"
      {{:value, %{val: v, left: l, right: r}}, q1} ->
        q2 = :queue.in(r, :queue.in(l, q1))
        bfs_tree(q2, max_nodes, count + 1, [summarize(v, 1) | acc])
      {{:value, other}, q1} ->
        bfs_tree(q1, max_nodes, count + 1, [summarize(other, 1) | acc])
    end
  end

  defp trunc_int(x) when is_integer(x), do: x
  defp trunc_int(x) when is_float(x), do: trunc(x)
  defp trunc_int(x), do: String.to_integer(to_string(x))
end

defmodule LcElixirInstrument do
  def instrument(ast) do
    Macro.prewalk(ast, fn
      {:defmodule, m, [alias_ast, [do: mod_body]]} ->
        {:defmodule, m, [alias_ast, [do: instrument_mod_body(mod_body)]]}
      other ->
        other
    end)
  end

  defp instrument_mod_body({:__block__, m, exprs}) do
    {:__block__, m, Enum.map(exprs, &instrument_mod_item/1)}
  end
  defp instrument_mod_body(expr), do: instrument_mod_item(expr)

  defp instrument_mod_item({op, m, [head, [do: body]]}) when op in [:def, :defp] do
    func_name = extract_func_name(head)
    instr_body = instr_expr_block(body, func_name)
    wrapped = wrap_enter_exit(instr_body)
    {op, m, [head, [do: wrapped]]}
  end
  defp instrument_mod_item(other), do: other

  defp extract_func_name({:when, _, [call, _]}), do: extract_func_name(call)
  defp extract_func_name({name, _, _}) when is_atom(name), do: Atom.to_string(name)
  defp extract_func_name(_), do: "<fn>"

  defp wrap_enter_exit(body) do
    enter_call = {{:., [], [{:__aliases__, [alias: false], [:LcDbg]}, :enter]}, [], []}
    exit_call = {{:., [], [{:__aliases__, [alias: false], [:LcDbg]}, :exit_fn]}, [], []}
    try_expr = {:try, [], [[do: body, after: exit_call]]}
    {:__block__, [], [enter_call, try_expr]}
  end

  defp instr_expr_block({:__block__, m, exprs}, func_name) do
    new_exprs =
      Enum.flat_map(exprs, fn expr ->
        instr_stmt(expr, func_name)
      end)
    {:__block__, m, new_exprs}
  end
  defp instr_expr_block(expr, func_name) do
    case instr_stmt(expr, func_name) do
      [single] -> single
      many -> {:__block__, [], many}
    end
  end

  defp instr_stmt(expr, func_name) do
    expr1 = instr_nested(expr, func_name)
    line = expr_line(expr)
    if is_integer(line) and line > 0 and not skip_step?(expr) do
      [make_step_ast(line, func_name), expr1]
    else
      [expr1]
    end
  end

  defp skip_step?({op, _, _}) when op in [:alias, :import, :require, :use, :@, :defstruct], do: true
  defp skip_step?(_), do: false

  defp expr_line({_op, meta, _args}) when is_list(meta), do: Keyword.get(meta, :line)
  defp expr_line(_), do: nil

  defp make_step_ast(line, func_name) do
    binding_call = {:binding, [], []}
    {{:., [], [{:__aliases__, [alias: false], [:LcDbg]}, :step]}, [], [line, func_name, binding_call]}
  end

  defp instr_nested({op, m, [cond_expr, clauses]}, func_name) when op in [:if, :unless] and is_list(clauses) do
    {op, m, [cond_expr, instr_kw_clauses(clauses, func_name)]}
  end
  defp instr_nested({:case, m, [scrut, clauses]}, func_name) when is_list(clauses) do
    {:case, m, [scrut, instr_kw_clauses(clauses, func_name)]}
  end
  defp instr_nested({:cond, m, [clauses]}, func_name) when is_list(clauses) do
    {:cond, m, [instr_kw_clauses(clauses, func_name)]}
  end
  defp instr_nested({:try, m, [clauses]}, func_name) when is_list(clauses) do
    {:try, m, [instr_kw_clauses(clauses, func_name)]}
  end
  defp instr_nested({:with, m, args}, func_name) when is_list(args) do
    case List.pop_at(args, -1) do
      {clauses, prefix} when is_list(clauses) ->
        {:with, m, prefix ++ [instr_kw_clauses(clauses, func_name)]}
      _ ->
        {:with, m, args}
    end
  end
  defp instr_nested({:for, m, args}, func_name) when is_list(args) do
    case List.pop_at(args, -1) do
      {clauses, prefix} when is_list(clauses) ->
        {:for, m, prefix ++ [instr_kw_clauses(clauses, func_name)]}
      _ ->
        {:for, m, args}
    end
  end
  defp instr_nested({:fn, m, clauses}, func_name) when is_list(clauses) do
    {:fn, m, Enum.map(clauses, &instr_arrow(&1, func_name))}
  end
  defp instr_nested({:=, m, [lhs, rhs]}, func_name) do
    {:=, m, [lhs, instr_nested(rhs, func_name)]}
  end
  defp instr_nested({:__block__, m, exprs}, func_name) do
    instr_expr_block({:__block__, m, exprs}, func_name)
  end
  defp instr_nested({:|>, m, [lhs, rhs]}, func_name) do
    {:|>, m, [instr_nested(lhs, func_name), instr_nested(rhs, func_name)]}
  end
  defp instr_nested({{:., dm, [mod_or_expr, fun]}, m, args}, func_name) when is_list(args) do
    {{:., dm, [instr_nested(mod_or_expr, func_name), fun]}, m, Enum.map(args, &instr_nested(&1, func_name))}
  end
  defp instr_nested({call, m, args}, func_name)
       when is_atom(call) and is_list(args) and
              call not in [:quote, :defstruct, :@, :alias, :import, :require, :use, :__aliases__] do
    {call, m, Enum.map(args, &instr_nested(&1, func_name))}
  end
  defp instr_nested(other, _func_name), do: other

  defp instr_kw_clauses(clauses, func_name) do
    Enum.map(clauses, fn
      {key, body} when key in [:do, :else, :after] ->
        {key, instr_kw_body(body, func_name)}
      {key, arrows} when key in [:rescue, :catch, :else] and is_list(arrows) ->
        {key, Enum.map(arrows, &instr_arrow(&1, func_name))}
      other ->
        other
    end)
  end

  defp instr_kw_body(arrows, func_name) when is_list(arrows) do
    Enum.map(arrows, &instr_arrow(&1, func_name))
  end
  defp instr_kw_body(body, func_name), do: instr_expr_block(body, func_name)

  defp instr_arrow({:->, m, [pats, body]}, func_name) do
    {:->, m, [pats, instr_expr_block(body, func_name)]}
  end
  defp instr_arrow(other, _func_name), do: other
end

defmodule LcElixirDaemon do
  @default_time_limit_ms 15_000

  def main do
    proto_io = Process.group_leader()
    :io.setopts(proto_io, encoding: :unicode, binary: true)
    emit(proto_io, %{"event" => "ready"})
    loop(proto_io)
  end

  defp loop(proto_io) do
    case IO.gets(proto_io, "") do
      :eof ->
        :ok

      {:error, _} ->
        :ok

      line_raw ->
        line = line_raw |> to_string() |> String.trim()
        if line == "" do
          loop(proto_io)
        else
          case LcJson.decode(line) do
            {:ok, %{"cmd" => "quit"}} ->
              :ok

            {:ok, %{"cmd" => "start"} = msg} ->
              case handle_start(proto_io, msg) do
                :quit -> :ok
                :ok -> loop(proto_io)
              end

            {:ok, %{"cmd" => other}} ->
              emit(proto_io, %{"event" => "error", "message" => "Unknown command: #{inspect(other)}"})
              loop(proto_io)

            {:ok, _} ->
              emit(proto_io, %{"event" => "error", "message" => "Expected JSON object"})
              loop(proto_io)

            {:error, reason} ->
              emit(proto_io, %{"event" => "error", "message" => "Invalid JSON: #{reason}"})
              loop(proto_io)
          end
        end
    end
  end

  defp handle_start(proto_io, msg) do
    code = msg |> Map.get("code", "") |> to_string()
    test_case = msg |> Map.get("testCase", "") |> to_string()
    meta = case Map.get(msg, "metaData") do
      m when is_map(m) -> m
      _ -> %{}
    end
    bps =
      case Map.get(msg, "breakpoints") do
        l when is_list(l) -> MapSet.new(l, fn x -> if is_float(x), do: trunc(x), else: x end)
        _ -> MapSet.new()
      end

    case Code.string_to_quoted(code, file: "solution.exs") do
      {:error, {line, err, token}} ->
        emit(proto_io, %{
          "event" => "exited",
          "returnValue" => nil,
          "stdout" => "",
          "error" => "Line #{inspect(line)}: #{format_syntax_err(err)} #{inspect(token)}"
        })
        :ok

      {:ok, ast} ->
        instr_ast = LcElixirInstrument.instrument(ast)
        compile_res =
          try do
            modules = Code.compile_quoted(instr_ast, "solution.exs") |> Keyword.keys()
            {:ok, modules}
          rescue
            e -> {:error, Exception.format(:error, e, __STACKTRACE__)}
          catch
            kind, reason -> {:error, "#{kind}: #{inspect(reason)}"}
          end

        case compile_res do
          {:error, comp_err} ->
            emit(proto_io, %{
              "event" => "exited",
              "returnValue" => nil,
              "stdout" => "",
              "error" => comp_err
            })
            :ok

          {:ok, modules} ->
            try do
              run_solution(proto_io, meta, test_case, bps, modules)
            after
              purge_modules(modules)
            end
        end
    end
  end

  defp format_syntax_err({msg_before, msg_after}) when is_binary(msg_before) or is_list(msg_before) do
    "#{msg_before}#{msg_after}"
  end
  defp format_syntax_err(other), do: to_string(other)

  defp run_design(%{"className" => name, "calls" => calls}, modules) do
    module = Enum.find(modules, &(Atom.to_string(&1) == "Elixir." <> name)) ||
      Enum.find(modules, &(&1 == Solution)) || raise "Module #{name} not found"
    available = module.__info__(:functions)
    Enum.map(calls, fn call ->
      params = call["args"]
      {:ok, args} = deserialize_args(params, Enum.map(params, & &1["raw"]))
      method = call["method"]
      names = if call["ctor"], do: ["init", "constructor", "new"], else: [camel_to_snake(method), method]
      case Enum.find(available, fn {func, arity} -> arity == length(args) and Atom.to_string(func) in names end) do
        nil -> raise "Unknown method #{method}/#{length(args)} on #{inspect(module)}"
        {func, _} ->
          value = apply(module, func, args)
          serialize_return(call["returns"], value)
      end
    end)
  end

  defp run_solution(proto_io, meta, test_case, bps, modules) do
    param_defs = case Map.get(meta, "params") do
      l when is_list(l) -> l
      _ -> []
    end
    fn_name = meta |> Map.get("name", "") |> to_string()
    snake_name = camel_to_snake(fn_name)
    arity = length(param_defs)
    target_fn = if meta["design"], do: :design, else: resolve_target_fn(snake_name, fn_name, arity)

    cond do
      is_nil(target_fn) ->
        emit(proto_io, %{
          "event" => "exited",
          "returnValue" => nil,
          "stdout" => "",
          "error" => "Function '#{snake_name}/#{arity}' not found on Solution"
        })
        :ok

      true ->
        raw_lines =
          test_case
          |> String.split("\n")
          |> Enum.map(&String.trim/1)
          |> Enum.reject(&(&1 == ""))

        case deserialize_args(param_defs, raw_lines) do
          {:error, err} ->
            emit(proto_io, %{
              "event" => "exited",
              "returnValue" => nil,
              "stdout" => "",
              "error" => err
            })
            :ok

          {:ok, args} ->
            ret_type = get_in(meta, ["return", "type"]) |> to_string()
            {:ok, io_pid} = StringIO.open("")
            daemon_pid = self()
            start_ms = System.monotonic_time(:millisecond)
            limit_ms = time_limit_ms()

            {worker_pid, mon_ref} =
              spawn_monitor(fn ->
                Process.group_leader(self(), io_pid)
                Process.put(:lc_dbg, %{
                  daemon_pid: daemon_pid,
                  io_pid: io_pid,
                  out_cursor: 0,
                  mode: :run,
                  target_depth: -1,
                  depth: 0,
                  bps: bps,
                  steps: 0,
                  start_ms: start_ms,
                  time_limit_ms: limit_ms,
                  last_line: nil,
                  last_func: "",
                  last_bindings: []
                })

                try do
                  ret_val = if meta["design"] do
                    run_design(meta["design"], modules)
                  else
                    serialize_return(ret_type, apply(Solution, target_fn, args))
                  end
                  st = Process.get(:lc_dbg)
                  stdout = LcDbg.drain_stdout(io_pid, st.out_cursor)
                  send(daemon_pid, {:worker_ok, self(), ret_val, stdout})
                rescue
                  e ->
                    st = Process.get(:lc_dbg)
                    stdout = LcDbg.drain_stdout(io_pid, st.out_cursor)
                    snap =
                      if is_integer(st.last_line) and st.last_line >= 1 do
                        Process.put(:lc_refs, %{})
                        %{line: st.last_line, func: st.last_func, locals: LcDbg.bindings_to_locals(st.last_bindings)}
                      else
                        nil
                      end
                    send(daemon_pid, {:worker_err, self(), "#{inspect(e.__struct__)}: #{Exception.message(e)}", stdout, snap})
                catch
                  :throw, :lc_abort_run ->
                    send(daemon_pid, {:worker_abort, self()})
                  :throw, :lc_daemon_quit ->
                    send(daemon_pid, {:worker_quit, self()})
                  :throw, :lc_time_limit ->
                    st = Process.get(:lc_dbg)
                    stdout = LcDbg.drain_stdout(io_pid, st.out_cursor)
                    send(daemon_pid, {:worker_err, self(), "Time limit exceeded", stdout, nil})
                  kind, reason ->
                    st = Process.get(:lc_dbg)
                    stdout = LcDbg.drain_stdout(io_pid, st.out_cursor)
                    snap =
                      if is_integer(st.last_line) and st.last_line >= 1 do
                        Process.put(:lc_refs, %{})
                        %{line: st.last_line, func: st.last_func, locals: LcDbg.bindings_to_locals(st.last_bindings)}
                      else
                        nil
                      end
                    send(daemon_pid, {:worker_err, self(), "#{kind}: #{inspect(reason)}", stdout, snap})
                end
              end)

            res_status = drive_worker(proto_io, worker_pid, mon_ref, io_pid)
            StringIO.close(io_pid)
            res_status
        end
    end
  end

  defp drive_worker(proto_io, worker_pid, mon_ref, io_pid) do
    receive do
      {:emit, ^worker_pid, ev_map} ->
        emit(proto_io, ev_map)
        drive_worker(proto_io, worker_pid, mon_ref, io_pid)

      {:need_cmd, ^worker_pid} ->
        case IO.gets(proto_io, "") do
          :eof ->
            send(worker_pid, {:cmd, %{"cmd" => "daemon_quit"}})
            drive_worker(proto_io, worker_pid, mon_ref, io_pid)

          {:error, _} ->
            send(worker_pid, {:cmd, %{"cmd" => "daemon_quit"}})
            drive_worker(proto_io, worker_pid, mon_ref, io_pid)

          line_raw ->
            line = line_raw |> to_string() |> String.trim()
            if line == "" do
              send(self(), {:need_cmd, worker_pid})
              drive_worker(proto_io, worker_pid, mon_ref, io_pid)
            else
              case LcJson.decode(line) do
                {:ok, cmd_map} when is_map(cmd_map) ->
                  send(worker_pid, {:cmd, cmd_map})
                {:ok, _} ->
                  emit(proto_io, %{"event" => "error", "message" => "Expected JSON object"})
                  send(self(), {:need_cmd, worker_pid})
                {:error, reason} ->
                  emit(proto_io, %{"event" => "error", "message" => "Invalid JSON: #{reason}"})
                  send(self(), {:need_cmd, worker_pid})
              end
              drive_worker(proto_io, worker_pid, mon_ref, io_pid)
            end
        end

      {:worker_ok, ^worker_pid, ret_val, stdout} ->
        wait_down(mon_ref, worker_pid)
        emit(proto_io, %{
          "event" => "exited",
          "returnValue" => ret_val,
          "stdout" => stdout,
          "error" => nil
        })
        :ok

      {:worker_abort, ^worker_pid} ->
        wait_down(mon_ref, worker_pid)
        emit(proto_io, %{"event" => "cancelled"})
        :ok

      {:worker_quit, ^worker_pid} ->
        wait_down(mon_ref, worker_pid)
        :quit

      {:worker_err, ^worker_pid, err_str, stdout, snap} ->
        wait_down(mon_ref, worker_pid)
        ev = %{
          "event" => "exited",
          "returnValue" => nil,
          "stdout" => stdout,
          "error" => err_str
        }
        ev =
          case snap do
            %{line: ln, func: fn_name, locals: locs} ->
              ev
              |> Map.put("line", ln)
              |> Map.put("function", fn_name)
              |> Map.put("locals", locs)
            _ ->
              ev
          end
        emit(proto_io, ev)
        :ok

      {:DOWN, ^mon_ref, :process, ^worker_pid, reason} ->
        emit(proto_io, %{
          "event" => "exited",
          "returnValue" => nil,
          "stdout" => "",
          "error" => "Process exited: #{inspect(reason)}"
        })
        :ok
    end
  end

  defp wait_down(mon_ref, worker_pid) do
    receive do
      {:DOWN, ^mon_ref, :process, ^worker_pid, _} -> :ok
    after
      2000 -> Process.demonitor(mon_ref, [:flush])
    end
  end

  defp purge_modules(modules) do
    for mod <- modules do
      :code.purge(mod)
      :code.delete(mod)
      :code.purge(mod)
    end
  end

  defp resolve_target_fn(snake_name, fn_name, arity) do
    if Code.ensure_loaded?(Solution) do
      s_atom = safe_existing_atom(snake_name)
      f_atom = safe_existing_atom(fn_name)
      cond do
        s_atom && function_exported?(Solution, s_atom, arity) -> s_atom
        f_atom && function_exported?(Solution, f_atom, arity) -> f_atom
        true -> nil
      end
    else
      nil
    end
  end

  defp safe_existing_atom(""), do: nil
  defp safe_existing_atom(str) do
    String.to_existing_atom(str)
  rescue
    ArgumentError -> nil
  end

  defp deserialize_args(param_defs, raw_lines) do
    param_defs
    |> Enum.with_index()
    |> Enum.reduce_while({:ok, []}, fn {pdef, idx}, {:ok, acc} ->
      type_str = pdef |> Map.get("type", "") |> to_string()
      raw_line = Enum.at(raw_lines, idx, "null")
      case LcJson.decode(raw_line) do
        {:ok, val} -> {:cont, {:ok, [convert_param(type_str, val) | acc]}}
        {:error, reason} -> {:halt, {:error, "Invalid testcase JSON: #{reason}"}}
      end
    end)
    |> case do
      {:ok, rev} -> {:ok, Enum.reverse(rev)}
      err -> err
    end
  end

  defp convert_param("ListNode", val), do: deserialize_list(val)
  defp convert_param("TreeNode", val), do: deserialize_tree(val)
  defp convert_param("list<ListNode>", val) when is_list(val), do: Enum.map(val, &deserialize_list/1)
  defp convert_param("ListNode[]", val) when is_list(val), do: Enum.map(val, &deserialize_list/1)
  defp convert_param("character", <<c::utf8, _::binary>>), do: c
  defp convert_param("character[]", val) when is_list(val) do
    Enum.map(val, fn
      <<c::utf8, _::binary>> -> c
      other -> other
    end)
  end
  defp convert_param(_, val), do: val

  defp deserialize_list(val) when is_list(val) and val != [] do
    List.foldr(val, nil, fn v, nxt -> %ListNode{val: v, next: nxt} end)
  end
  defp deserialize_list(_), do: nil

  defp deserialize_tree([root_val | rest]) when not is_nil(root_val) do
    nodes = %{1 => {root_val, nil, nil}}
    {nodes, _} = fill_tree_queue(:queue.from_list([1]), rest, nodes, 2)
    materialize_tree(1, nodes)
  end
  defp deserialize_tree(_), do: nil

  defp fill_tree_queue(_q, [], nodes, next_id), do: {nodes, next_id}
  defp fill_tree_queue(q, vals, nodes, next_id) do
    case :queue.out(q) do
      {:empty, _} ->
        {nodes, next_id}
      {{:value, id}, q1} ->
        {v, _, _} = Map.fetch!(nodes, id)
        {lid, q2, nodes1, next_id1, vals1} =
          case vals do
            [nil | t1] -> {nil, q1, nodes, next_id, t1}
            [lv | t1] ->
              lid = next_id
              {lid, :queue.in(lid, q1), Map.put(nodes, lid, {lv, nil, nil}), next_id + 1, t1}
            [] -> {nil, q1, nodes, next_id, []}
          end
        {rid, q3, nodes2, next_id2, vals2} =
          case vals1 do
            [nil | t2] -> {nil, q2, nodes1, next_id1, t2}
            [rv | t2] ->
              rid = next_id1
              {rid, :queue.in(rid, q2), Map.put(nodes1, rid, {rv, nil, nil}), next_id1 + 1, t2}
            [] -> {nil, q2, nodes1, next_id1, []}
          end
        fill_tree_queue(q3, vals2, Map.put(nodes2, id, {v, lid, rid}), next_id2)
    end
  end

  defp materialize_tree(nil, _nodes), do: nil
  defp materialize_tree(id, nodes) do
    {v, lid, rid} = Map.fetch!(nodes, id)
    %TreeNode{val: v, left: materialize_tree(lid, nodes), right: materialize_tree(rid, nodes)}
  end

  defp serialize_return("void", _), do: nil
  defp serialize_return(_, nil), do: nil
  defp serialize_return(_, %{__struct__: ListNode} = head), do: LcDbg.serialize_list(head, :result)
  defp serialize_return(_, %{__struct__: TreeNode} = root), do: LcDbg.serialize_tree(root, :result)
  defp serialize_return(_, val) when is_binary(val), do: val
  defp serialize_return(_, val) when is_list(val), do: Enum.map(val, &serialize_return(nil, &1))
  defp serialize_return(_, val), do: LcDbg.summarize(val, 0)

  defp camel_to_snake(name) do
    name
    |> String.replace(~r/([A-Z]+)([A-Z][a-z])/, "\\1_\\2")
    |> String.replace(~r/([a-z0-9])([A-Z])/, "\\1_\\2")
    |> String.downcase()
  end

  defp time_limit_ms do
    case System.get_env("LC_TIME_LIMIT") do
      nil -> @default_time_limit_ms
      s ->
        case Float.parse(s) do
          {f, _} -> round(f * 1000)
          :error -> @default_time_limit_ms
        end
    end
  end

  defp emit(proto_io, map) do
    IO.puts(proto_io, LcJson.encode(map))
  end
end

LcElixirDaemon.main()
