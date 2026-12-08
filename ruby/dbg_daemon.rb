#!/usr/bin/env ruby
# SPDX-License-Identifier: GPL-2.0-or-later
# Resident Ruby debug daemon for LeetCode problems (stdlib only, native TracePoint).
# Protocol: line-delimited JSON over stdin/stdout.
# Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
# Events:   ready, stopped, evalResult, exited, error.

require "json"
require "stringio"

$stdout.sync = true
$stderr.sync = true

PROTO_OUT = $stdout
PROTO_IN = $stdin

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

def serialize_list(head, max_nodes = 64)
  out = []
  seen = {}
  cur = head
  while cur && out.length < max_nodes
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

def serialize_tree(root, max_nodes = 64)
  return [] if root.nil?
  out = []
  q = [root]
  seen = {}
  count = 0
  while !q.empty? && count < max_nodes
    cur = q.shift
    if cur.nil?
      out << nil
    elsif seen[cur.object_id]
      out << "<cycle>"
    else
      seen[cur.object_id] = true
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
  case val
  when nil, true, false, Integer
    val
  when Float
    val.finite? ? val : val.to_s
  when String
    val.length > 256 ? "#{val[0, 256]}..." : val
  when Symbol
    ":#{val}"
  when ListNode
    { "$type" => "ListNode", "val" => val.val, "list" => serialize_list(val) }
  when TreeNode
    { "$type" => "TreeNode", "val" => val.val, "tree" => serialize_tree(val) }
  else
    return val.inspect[0, 120] if depth >= 3
    return "<cycle>" if seen[val.object_id]
    seen = seen.merge(val.object_id => true)
    if val.is_a?(Array)
      arr = val.first(32).map { |x| summarize_value(x, depth + 1, seen) }
      arr << "..." if val.length > 32
      arr
    elsif val.is_a?(Hash)
      out = {}
      val.each_with_index do |(k, v), idx|
        if idx >= 32
          out["..."] = "(#{val.length} items)"
          break
        end
        out[k.to_s] = summarize_value(v, depth + 1, seen)
      end
      out
    else
      s = val.inspect
      s.length > 120 ? "#{s[0, 120]}..." : s
    end
  end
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
  summarize_value(val)
end

def camel_to_snake(name)
  name.gsub(/([A-Z]+)([A-Z][a-z])/, '\1_\2')
      .gsub(/([a-z\d])([A-Z])/, '\1_\2')
      .downcase
end

VIRTUAL_FILE = "<leetcode_solution>"
TIME_LIMIT_SEC = (ENV["LC_TIME_LIMIT"] || "15").to_f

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

  unless target_sym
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

  trace = TracePoint.new(:line, :call, :return) do |tp|
    next unless tp.path == VIRTUAL_FILE
    case tp.event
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

      b = tp.binding
      locals = {}
      b.local_variables.each do |v|
        next if v.to_s.start_with?("_")
        locals[v.to_s] = summarize_value(b.local_variable_get(v))
      end

      emit({
        "event" => "stopped",
        "line" => tp.lineno,
        "function" => tp.method_id.to_s,
        "locals" => locals,
        "stdout" => drain_stdout.call,
      })

      loop do
        raw = PROTO_IN.gets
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
        when "eval"
          expr = cmsg["expr"].to_s
          begin
            val = b.eval(expr)
            emit({ "event" => "evalResult", "value" => summarize_value(val) })
          rescue Exception => e
            emit({ "event" => "evalResult", "error" => "#{e.class}: #{e.message}" })
          end
        when "quit"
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
  aborted = false

  begin
    trace.enable
    raw_res = runner.public_send(target_sym, *args)
    trace.disable
    ret_val = serialize_return((meta["return"] || {})["type"].to_s, raw_res)
  rescue AbortRun
    aborted = true
  rescue TimeLimitExceeded
    err_str = "Time limit exceeded"
  rescue Exception => e
    err_str = "#{e.class}: #{e.message}"
  ensure
    trace.disable if trace.enabled?
    $stdout = old_stdout
  end

  return daemon_quitting if aborted
  emit({
    "event" => "exited",
    "returnValue" => ret_val,
    "stdout" => drain_stdout.call,
    "error" => err_str,
  })
  false
end

emit({ "event" => "ready" })

while (line = PROTO_IN.gets)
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
  when "start"
    break if handle_start(msg)
  else
    emit({ "event" => "error", "message" => "Unknown command: #{msg['cmd']}" })
  end
end
