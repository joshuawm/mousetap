#!/usr/bin/env ruby
# SPDX-License-Identifier: Apache-2.0
# Resident Ruby debug daemon for LeetCode problems (stdlib only, native TracePoint).
# Protocol: line-delimited JSON over stdin/stdout.
# Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
# Events:   ready, stopped, evalResult, exited, error.

require "json"
require "set"
require "stringio"
$LOAD_PATH.unshift(__dir__) unless $LOAD_PATH.include?(__dir__)
require "algorithms"

$stdout.sync = true
$stderr.sync = true

PROTO_OUT = $stdout
PROTO_IN = $stdin
INPUT_BUFFER = String.new(encoding: Encoding::BINARY)

def read_protocol_line
  offset = 0
  loop do
    newline = INPUT_BUFFER.index("\n", offset)
    return INPUT_BUFFER.slice!(0, newline + 1) if newline
    offset = INPUT_BUFFER.bytesize
    INPUT_BUFFER << PROTO_IN.readpartial(65536)
  end
rescue EOFError
  INPUT_BUFFER.slice!(0, INPUT_BUFFER.bytesize) unless INPUT_BUFFER.empty?
end

class ListNode
  attr_accessor :val, :next
  def initialize(val = 0, _next = nil)
    @val = val
    @next = _next
  end
end

class TreeNode
  attr_accessor :val, :left, :right
  def initialize(val = 0, left = nil, right = nil)
    @val = val
    @left = left
    @right = right
  end
end

class AbortRun < StandardError; end
class TimeLimitExceeded < StandardError; end

def emit(obj)
  PROTO_OUT.puts(JSON.generate(obj))
  PROTO_OUT.flush
end

def serialize_list(head)
  out = []
  seen = {}
  cur = head
  while cur
    raise RangeError, "ListNode result exceeds node limit" if out.length >= 100_000
    if seen[cur.object_id]
      out << "<cycle>"
      break
    end
    seen[cur.object_id] = true
    out << cur.val
    cur = cur.next
  end
  out
end

def serialize_tree(root, max_nodes = nil)
  return [] if root.nil?
  out = []
  q = [root]
  seen = {}
  count = 0
  while !q.empty? && (!max_nodes || count < max_nodes)
    cur = q.shift
    if cur.nil?
      out << nil
    elsif seen[cur.object_id]
      out << "<cycle>"
    else
      seen[cur.object_id] = true
      raise RangeError, "TreeNode result exceeds node limit" if count >= 100_000
      out << cur.val
      count += 1
      q << cur.left
      q << cur.right
    end
  end
  out.pop while !out.empty? && out.last.nil?
  out
end

def summarize_value(val, depth = 0, seen = {})
  preview = preview_value(val, depth, seen)
  items = preview["items"] || preview["entries"] || preview["fields"]
  if items && items.length < preview["len"]
    preview["ref"] = val.object_id
    Thread.current[:lc_refs][val.object_id] = [val, preview["k"]]
  end
  preview
end

def expand_value(msg)
  reply = { "event" => "expandResult", "reqId" => msg["reqId"], "ref" => msg["ref"] }
  value, kind = Thread.current[:lc_refs][msg["ref"]]
  return reply.merge("error" => "Invalid ref") unless value
  start = [msg["start"].to_i, 0].max
  count = msg.fetch("count", 32).to_i.clamp(1, 128)
  page = { "k" => kind }
  if kind == "struct"
    names = value.instance_variables
    page["len"] = names.length
    page["t"] = value.class.name || "Object"
    page["fields"] = (names.slice(start, count) || []).map do |iv|
      [iv.to_s.delete_prefix("@"), summarize_value(value.instance_variable_get(iv), 1)]
    end
  elsif value.is_a?(Array)
    page["len"] = Array.instance_method(:length).bind_call(value)
    slice = Array.instance_method(:slice).bind_call(value, start, count)
    page["items"] = (slice || []).map { |item| summarize_value(item, 1) }
  elsif kind == "map"
    page["len"] = Hash.instance_method(:length).bind_call(value)
    page["entries"] = hash_page(value, start, count, 1, {})
  else
    page["len"] = value.length
    page["items"] = value.lazy.drop(start).take(count).map { |item| summarize_value(item, 1) }.force
  end
  reply.merge("value" => page)
end

def hash_page(value, start, count, depth, seen)
  entries = []
  index = 0
  Hash.instance_method(:each_pair).bind_call(value) do |key, item|
    if index >= start
      entries << [summarize_value(key, depth, seen), summarize_value(item, depth, seen)]
      break if entries.length == count
    end
    index += 1
  end
  entries
end

def preview_value(val, depth, seen)
  case val
  when nil
    { "k" => "null", "t" => "nil" }
  when true, false
    { "k" => "bool", "v" => val }
  when Integer
    { "k" => "int", "v" => val.to_s }
  when Float
    fv = val.nan? ? "NaN" : val.infinite? ? (val > 0 ? "Inf" : "-Inf") : val
    { "k" => "float", "v" => fv }
  when String
    if val.length > 256
      { "k" => "str", "v" => val[0, 256], "len" => val.length, "trunc" => true }
    else
      { "k" => "str", "v" => val }
    end
  when Symbol
    { "k" => "raw", "t" => "Symbol", "text" => ":#{val}" }
  when ListNode
    nodes = []
    vis = {}
    cur = val
    cycle_to = nil
    while cur && nodes.length < 64
      if vis.key?(cur.object_id)
        cycle_to = vis[cur.object_id]
        break
      end
      vis[cur.object_id] = nodes.length
      nodes << { "k" => "int", "v" => cur.val.to_s }
      cur = cur.next
    end
    res = { "k" => "list", "val" => { "k" => "int", "v" => val.val.to_s }, "nodes" => nodes }
    cycle_to = vis[cur.object_id] if cur
    res["cycleTo"] = cycle_to unless cycle_to.nil?
    res["trunc"] = true if cur && cycle_to.nil?
    res
  when TreeNode
    raw = serialize_tree(val, 64)
    nodes = raw.map { |x| x.nil? ? nil : x == "<cycle>" ? { "k" => "raw", "text" => "<cycle>" } : { "k" => "int", "v" => x.to_s } }
    { "k" => "tree", "val" => { "k" => "int", "v" => val.val.to_s }, "nodes" => nodes }
  else
    return { "k" => "raw", "text" => "<cycle>" } if seen[val.object_id]
    seen = seen.merge(val.object_id => true)
    if val.is_a?(Array)
      slice = depth < 3 ? Array.instance_method(:slice).bind_call(val, 0, 32) : []
      items = slice.map { |x| summarize_value(x, depth + 1, seen) }
      { "k" => "seq", "t" => "Array", "len" => Array.instance_method(:length).bind_call(val), "items" => items }
    elsif val.is_a?(Hash)
      entries = depth < 3 ? hash_page(val, 0, 32, depth + 1, seen) : []
      { "k" => "map", "t" => "Hash", "len" => Hash.instance_method(:length).bind_call(val), "entries" => entries }
    elsif defined?(Set) && val.instance_of?(Set)
      items = depth < 3 ? val.first(32).map { |x| summarize_value(x, depth + 1, seen) } : []
      { "k" => "set", "t" => "Set", "len" => val.length, "items" => items }
    else
      ivars = val.instance_variables
      unless ivars.empty?
        fields = ivars.first(depth < 3 ? 32 : 0).map { |iv| [iv.to_s.sub(/^@/, ""), summarize_value(val.instance_variable_get(iv), depth + 1, seen)] }
        { "k" => "struct", "t" => val.class.name || "Object", "len" => ivars.length, "fields" => fields }
      else
        type = val.class.name || "Object"
        { "k" => "raw", "t" => type, "text" => "<#{type}>" }
      end
    end
  end
end

def summarize_plain(val, depth = 0)
  return val if val.nil? || val == true || val == false || val.is_a?(Integer) || val.is_a?(Float) || val.is_a?(String)
  return serialize_list(val) if val.is_a?(ListNode)
  return serialize_tree(val) if val.is_a?(TreeNode)
  return val.map { |x| summarize_plain(x, depth + 1) } if val.is_a?(Array) && depth < 5
  val.to_s
end

def deserialize_list(arr)
  return nil unless arr.is_a?(Array) && !arr.empty?
  dummy = ListNode.new(0)
  cur = dummy
  arr.each do |v|
    cur.next = ListNode.new(v)
    cur = cur.next
  end
  dummy.next
end

def deserialize_tree(arr)
  return nil unless arr.is_a?(Array) && !arr.empty? && !arr[0].nil?
  root = TreeNode.new(arr[0])
  q = [root]
  i = 1
  while !q.empty? && i < arr.length
    cur = q.shift
    if i < arr.length && !arr[i].nil?
      cur.left = TreeNode.new(arr[i])
      q << cur.left
    end
    i += 1
    if i < arr.length && !arr[i].nil?
      cur.right = TreeNode.new(arr[i])
      q << cur.right
    end
    i += 1
  end
  root
end

def deserialize_param(type_name, raw_line)
  val = JSON.parse(raw_line)
  case type_name
  when "ListNode" then deserialize_list(val)
  when "TreeNode" then deserialize_tree(val)
  else val
  end
end

def serialize_return(return_type, val)
  return nil if return_type == "void" || val.nil?
  return serialize_list(val) if val.is_a?(ListNode)
  return serialize_tree(val) if val.is_a?(TreeNode)
  summarize_plain(val)
end

def camel_to_snake(name)
  name.gsub(/([A-Z]+)([A-Z][a-z])/, '\1_\2')
      .gsub(/([a-z\d])([A-Z])/, '\1_\2')
      .downcase
end

VIRTUAL_FILE = "<leetcode_solution>"
TIME_LIMIT_SEC = (ENV["LC_TIME_LIMIT"] || "15").to_f

def capture_locals(frame)
  locals = {}
  frame.local_variables.each do |name|
    next if name.to_s.start_with?("_")
    locals[name.to_s] = summarize_value(frame.local_variable_get(name))
  end
  receiver = frame.receiver
  receiver.instance_variables.each do |name|
    locals[name.to_s] = summarize_value(receiver.instance_variable_get(name))
  end
  locals
end

def handle_start(msg)
  code = msg["code"] || ""
  test_case = msg["testCase"] || ""
  meta = msg["metaData"] || {}
  bps = {}
  (msg["breakpoints"] || []).each { |b| bps[b.to_i] = true }

  mod = Module.new
  begin
    mod.module_eval(code, VIRTUAL_FILE, 1)
  rescue SyntaxError => e
    emit({ "event" => "exited", "returnValue" => nil, "stdout" => "", "error" => e.message })
    return
  end

  fn_name = meta["name"].to_s
  snake_name = camel_to_snake(fn_name)
  target_sym = if mod.instance_methods(false).include?(snake_name.to_sym)
                 snake_name.to_sym
               elsif mod.instance_methods(false).include?(fn_name.to_sym)
                 fn_name.to_sym
               else
                 nil
               end

  design = meta["design"]
  unless design || target_sym
    emit({ "event" => "exited", "returnValue" => nil, "stdout" => "", "error" => "Function '#{snake_name}' (or '#{fn_name}') not found" })
    return
  end

  runner = Object.new
  runner.extend(mod)

  param_defs = meta["params"] || []
  raw_lines = test_case.split("\n").reject { |l| l.strip.empty? }
  args = param_defs.each_with_index.map do |p, idx|
    deserialize_param(p["type"].to_s, raw_lines[idx] || "null")
  end

  user_out = StringIO.new
  out_cursor = 0
  drain_stdout = lambda do
    s = user_out.string
    return "" if out_cursor >= s.length
    delta = s[out_cursor..]
    out_cursor = s.length
    delta.length > 65536 ? delta[0, 65536] : delta
  end

  mode = :run
  depth = 0
  target_depth = -1
  steps = 0
  start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  daemon_quitting = false
  crash_exc = nil
  crash_line = nil
  crash_func = ""
  crash_locals = nil

  trace = TracePoint.new(:line, :call, :return, :raise) do |tp|
    next unless tp.path == VIRTUAL_FILE
    case tp.event
    when :raise
      exc = tp.raised_exception
      next if exc.is_a?(AbortRun) || exc.is_a?(TimeLimitExceeded)
      crash_exc = exc
      crash_line = tp.lineno
      crash_func = tp.method_id.to_s
      Thread.current[:lc_refs] = {}
      crash_locals = capture_locals(tp.binding)
    when :call
      depth += 1
    when :return
      depth -= 1 if depth > 0
    when :line
      steps += 1
      if (steps & 0x3FF) == 0 && TIME_LIMIT_SEC > 0
        if Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time > TIME_LIMIT_SEC
          raise TimeLimitExceeded
        end
      end

      should_pause = bps[tp.lineno] ||
                     mode == :step_into ||
                     (mode == :step_over && depth <= target_depth) ||
                     (mode == :step_out && depth < target_depth)
      next unless should_pause
      Thread.current[:lc_refs] = {}

      b = tp.binding
      locals = capture_locals(b)

      emit({
        "event" => "stopped",
        "line" => tp.lineno,
        "function" => tp.method_id.to_s,
        "locals" => locals,
        "stdout" => drain_stdout.call,
      })

      loop do
        raw = read_protocol_line
        if raw.nil?
          daemon_quitting = true
          raise AbortRun
        end
        raw = raw.strip
        next if raw.empty?
        begin
          cmsg = JSON.parse(raw)
        rescue JSON::ParserError => e
          emit({ "event" => "error", "message" => "Invalid JSON: #{e.message}" })
          next
        end
        if cmsg["breakpoints"].is_a?(Array)
          bps = {}
          cmsg["breakpoints"].each { |bp| bps[bp.to_i] = true }
        end
        case cmsg["cmd"]
        when "setBreakpoints"
          next
        when "continue"
          mode = :run
          target_depth = -1
          break
        when "stepInto"
          mode = :step_into
          target_depth = depth
          break
        when "stepOver"
          mode = :step_over
          target_depth = depth
          break
        when "stepOut"
          mode = :step_out
          target_depth = depth
          break
        when "expand"
          emit(expand_value(cmsg))
        when "eval"
          expr = cmsg["expr"].to_s
          begin
            val = b.eval(expr)
            emit({ "event" => "evalResult", "value" => summarize_value(val) })
          rescue Exception => e
            emit({ "event" => "evalResult", "error" => "#{e.class}: #{e.message}" })
          end
        when "stop", "quit"
          daemon_quitting = cmsg["cmd"] == "quit"
          raise AbortRun
        else
          emit({ "event" => "error", "message" => "Unknown command while paused: #{cmsg['cmd']}" })
        end
      end
    end
  end

  old_stdout = $stdout
  $stdout = user_out
  ret_val = nil
  err_str = nil
  caught_exc = nil
  aborted = false

  begin
    trace.enable
    if design
      klass = mod.const_get(design["className"], false)
      instance = nil
      ret_val = design["calls"].map do |call|
        params = call["args"].map { |arg| deserialize_param(arg["type"], arg["raw"]) }
        if call["ctor"]
          instance = klass.new(*params)
          nil
        else
          method = camel_to_snake(call["method"])
          method = call["method"] unless instance.respond_to?(method)
          serialize_return(call["returns"], instance.public_send(method, *params))
        end
      end
    else
      raw_res = runner.public_send(target_sym, *args)
      ret_val = serialize_return((meta["return"] || {})["type"].to_s, raw_res)
    end
    trace.disable
  rescue AbortRun
    aborted = true
  rescue TimeLimitExceeded
    err_str = "Time limit exceeded"
  rescue Exception => e
    caught_exc = e
    err_str = "#{e.class}: #{e.message}"
  ensure
    trace.disable if trace.enabled?
    Thread.current[:lc_refs] = nil
    $stdout = old_stdout
  end

  if aborted
    emit({ "event" => "cancelled" })
    return daemon_quitting
  end
  ev = {
    "event" => "exited",
    "returnValue" => ret_val,
    "stdout" => drain_stdout.call,
    "error" => err_str,
  }
  if err_str && caught_exc && crash_exc.equal?(caught_exc)
    ev["line"] = crash_line if crash_line && crash_line >= 1
    ev["function"] = crash_func unless crash_func.empty?
    ev["locals"] = crash_locals if crash_locals
  end
  emit(ev)
  false
end

emit({ "event" => "ready" })

while (line = read_protocol_line)
  line = line.strip
  next if line.empty?
  begin
    msg = JSON.parse(line)
  rescue JSON::ParserError => e
    emit({ "event" => "error", "message" => "Invalid JSON: #{e.message}" })
    next
  end
  unless msg.is_a?(Hash)
    emit({ "event" => "error", "message" => "Expected JSON object" })
    next
  end
  case msg["cmd"]
  when "quit"
    break
  when "stop"
    emit({ "event" => "cancelled" })
  when "start"
    reader, writer = IO.pipe
    pid = Process.fork do
      reader.close
      quitting = handle_start(msg)
      writer.write(INPUT_BUFFER)
      writer.close
      exit!(quitting ? 2 : 0)
    end
    writer.close
    INPUT_BUFFER.replace(reader.binmode.read)
    reader.close
    _, status = Process.wait2(pid)
    break if status.exitstatus == 2
    unless status.success?
      emit({ "event" => "exited", "error" => "Ruby worker exited unexpectedly." })
    end
  else
    emit({ "event" => "error", "message" => "Unknown command: #{msg['cmd']}" })
  end
end
