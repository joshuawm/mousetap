// SPDX-License-Identifier: GPL-2.0-or-later
// Resident Dart debug daemon for LeetCode problems (native Dart VM Service Protocol).
// Protocol: line-delimited JSON over stdin/stdout.
// Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
// Events:   ready, stopped, evalResult, exited, error.

import 'dart:async';
import 'dart:convert';
import 'dart:io';

void emit(Map<String, dynamic> obj) {
  stdout.writeln(jsonEncode(obj));
}

const int harnessLineOffset = 2;

String buildHarness(String userCode, Map<String, dynamic> meta, String testCase) {
  final fnName = meta['name'] as String? ?? 'solve';
  final params = (meta['params'] as List?)?.cast<Map<String, dynamic>>() ?? [];
  final retType = (meta['return'] as Map?)?['type'] as String? ?? 'void';
  final rawLines = testCase.split('\n').where((l) => l.trim().isNotEmpty).toList();

  final argExprs = <String>[];
  for (var i = 0; i < params.length; i++) {
    final pType = params[i]['type'] as String? ?? 'integer';
    final raw = i < rawLines.length ? rawLines[i].trim() : 'null';
    final lit = jsonEncode(raw);
    argExprs.add('_lcDeser($lit, ${jsonEncode(pType)})');
  }

  // Dart requires import directives at the top of the file (2 lines -> harnessLineOffset = 2).
  final buf = StringBuffer();
  buf.writeln("import 'dart:convert' as _lc_conv;");
  buf.writeln("import 'dart:io' as _lc_io;");
  buf.writeln(userCode);
  buf.writeln('''
// --- LC_HARNESS_BELOW ---

class ListNode {
  int val;
  ListNode? next;
  ListNode([this.val = 0, this.next]);
}

class TreeNode {
  int val;
  TreeNode? left;
  TreeNode? right;
  TreeNode([this.val = 0, this.left, this.right]);
}

dynamic _lcDeser(String raw, String type) {
  final v = _lc_conv.jsonDecode(raw);
  switch (type) {
    case 'integer': return (v as num).toInt();
    case 'long': return (v as num).toInt();
    case 'double': return (v as num).toDouble();
    case 'boolean': return v as bool;
    case 'string': return v as String;
    case 'integer[]': return (v as List).map((e) => (e as num).toInt()).toList();
    case 'string[]': return (v as List).map((e) => e as String).toList();
    case 'integer[][]': return (v as List).map((r) => (r as List).map((e) => (e as num).toInt()).toList()).toList();
    case 'ListNode':
      if (v is! List || v.isEmpty) return null;
      final dummy = ListNode(0);
      var cur = dummy;
      for (final x in v) { cur.next = ListNode((x as num).toInt()); cur = cur.next!; }
      return dummy.next;
    case 'TreeNode':
      if (v is! List || v.isEmpty || v[0] == null) return null;
      final root = TreeNode((v[0] as num).toInt());
      final q = <TreeNode>[root];
      var idx = 1;
      while (q.isNotEmpty && idx < v.length) {
        final cur = q.removeAt(0);
        if (idx < v.length && v[idx] != null) { cur.left = TreeNode((v[idx] as num).toInt()); q.add(cur.left!); }
        idx++;
        if (idx < v.length && v[idx] != null) { cur.right = TreeNode((v[idx] as num).toInt()); q.add(cur.right!); }
        idx++;
      }
      return root;
    default: return v;
  }
}

dynamic _lcSer(dynamic v) {
  if (v == null || v is bool || v is int || v is double || v is String) return v;
  if (v is ListNode) {
    final out = <dynamic>[];
    ListNode? cur = v;
    var n = 0;
    while (cur != null && n++ < 64) { out.add(cur.val); cur = cur.next; }
    return out;
  }
  if (v is TreeNode) {
    final out = <dynamic>[];
    final q = <TreeNode?>[v];
    var n = 0;
    while (q.isNotEmpty && n < 64) {
      final cur = q.removeAt(0);
      if (cur == null) { out.add(null); continue; }
      out.add(cur.val); n++; q.add(cur.left); q.add(cur.right);
    }
    while (out.isNotEmpty && out.last == null) out.removeLast();
    return out;
  }
  if (v is List) return v.map(_lcSer).toList();
  return v.toString();
}

void main() {
  final sol = Solution();
  final res = sol.$fnName(${argExprs.join(', ')});
  final out = ${retType == 'void' ? 'null' : '_lcSer(res)'};
  _lc_io.File('/tmp/lc_ret.json').writeAsStringSync(_lc_conv.jsonEncode(out));
}
''');
  return buf.toString();
}

class VmServiceClient {
  final WebSocket ws;
  int _nextId = 1;
  final Map<int, Completer<Map<String, dynamic>>> _pending = {};
  final StreamController<Map<String, dynamic>> _events = StreamController.broadcast();

  VmServiceClient(this.ws) {
    ws.listen((raw) {
      final msg = jsonDecode(raw as String) as Map<String, dynamic>;
      if (msg.containsKey('id')) {
        final id = int.tryParse(msg['id'].toString());
        final c = _pending.remove(id);
        if (c != null) {
          if (msg.containsKey('error')) {
            c.completeError(msg['error']!);
          } else {
            c.complete((msg['result'] as Map?)?.cast<String, dynamic>() ?? {});
          }
        }
      } else if (msg['method'] == 'streamNotify') {
        final params = (msg['params'] as Map?)?.cast<String, dynamic>() ?? {};
        _events.add(params);
      }
    }, onDone: () {
      for (final c in _pending.values) {
        if (!c.isCompleted) c.completeError('WebSocket closed');
      }
      _pending.clear();
      _events.close();
    });
  }

  Stream<Map<String, dynamic>> get events => _events.stream;

  Future<Map<String, dynamic>> call(String method, [Map<String, dynamic>? params]) {
    final id = _nextId++;
    final c = Completer<Map<String, dynamic>>();
    _pending[id] = c;
    ws.add(jsonEncode({'jsonrpc': '2.0', 'id': id.toString(), 'method': method, 'params': params ?? {}}));
    return c.future;
  }

  Future<void> close() => ws.close();
}

Future<dynamic> summarizeVmValue(VmServiceClient client, String isolateId, Map<String, dynamic>? val, [int depth = 0]) async {
  if (val == null) return null;
  final kind = val['kind'] as String?;
  final vs = val['valueAsString'] as String?;
  switch (kind) {
    case 'Null': return null;
    case 'Bool': return vs == 'true';
    case 'Int': return int.tryParse(vs ?? '') ?? vs;
    case 'Double': return double.tryParse(vs ?? '') ?? vs;
    case 'String': return vs ?? '';
    case 'List':
      if (depth < 3 && val['id'] is String) {
        try {
          final obj = await client.call('getObject', {
            'isolateId': isolateId,
            'objectId': val['id'],
            'offset': 0,
            'count': 32,
          });
          final elems = (obj['elements'] as List?) ?? [];
          final out = <dynamic>[];
          for (final e in elems) {
            out.add(await summarizeVmValue(client, isolateId, (e as Map?)?.cast<String, dynamic>(), depth + 1));
          }
          final len = (obj['length'] as num?)?.toInt() ?? out.length;
          if (len > 32) out.add('...');
          return out;
        } catch (_) {}
      }
      return '<List length=${val['length'] ?? '?'}>';
    case 'Map':
      if (depth < 3 && val['id'] is String) {
        try {
          final obj = await client.call('getObject', {
            'isolateId': isolateId,
            'objectId': val['id'],
            'offset': 0,
            'count': 32,
          });
          final assoc = (obj['associations'] as List?) ?? [];
          final out = <String, dynamic>{};
          for (final pair in assoc) {
            final pm = (pair as Map).cast<String, dynamic>();
            final k = await summarizeVmValue(client, isolateId, (pm['key'] as Map?)?.cast<String, dynamic>(), depth + 1);
            final v = await summarizeVmValue(client, isolateId, (pm['value'] as Map?)?.cast<String, dynamic>(), depth + 1);
            out[k.toString()] = v;
          }
          return out;
        } catch (_) {}
      }
      return '<Map length=${val['length'] ?? '?'}>';
    default:
      final cls = (val['class'] as Map?)?['name'] as String?;
      if (vs != null) return vs;
      final len = val['length'];
      if (len != null) return '<${cls ?? kind} length=$len>';
      return '<${cls ?? kind ?? 'Object'}>';
  }
}

Future<void> main() async {
  emit({'event': 'ready'});

  final cmdQueue = StreamQueue<String>(stdin.transform(utf8.decoder).transform(const LineSplitter()));
  while (await cmdQueue.hasNext) {
    final line = (await cmdQueue.next).trim();
    if (line.isEmpty) continue;
    Map<String, dynamic> msg;
    try {
      msg = (jsonDecode(line) as Map).cast<String, dynamic>();
    } catch (e) {
      emit({'event': 'error', 'message': 'Invalid JSON: $e'});
      continue;
    }
    final cmd = msg['cmd'] as String? ?? '';
    if (cmd == 'quit') break;
    if (cmd != 'start') {
      emit({'event': 'error', 'message': 'Unknown command: $cmd'});
      continue;
    }

    await handleStart(msg, cmdQueue);
  }
}

// Simple StreamQueue without package:async so zero external packages are needed!
class StreamQueue<T> {
  final StreamIterator<T> _it;
  bool _hasNextCached = false;
  bool _hasNextVal = false;
  StreamQueue(Stream<T> stream) : _it = StreamIterator<T>(stream);
  Future<bool> get hasNext async {
    if (!_hasNextCached) {
      _hasNextVal = await _it.moveNext();
      _hasNextCached = true;
    }
    return _hasNextVal;
  }
  Future<T> get next async {
    if (!_hasNextCached) await hasNext;
    _hasNextCached = false;
    return _it.current;
  }
}

Future<void> handleStart(Map<String, dynamic> msg, StreamQueue<String> cmdQueue) async {
  final code = msg['code'] as String? ?? '';
  final testCase = msg['testCase'] as String? ?? '';
  final meta = (msg['metaData'] as Map?)?.cast<String, dynamic>() ?? {};
  final bps = ((msg['breakpoints'] as List?) ?? []).map((e) => (e as num).toInt()).toSet();

  final srcPath = '/tmp/lc_main.dart';
  final retPath = '/tmp/lc_ret.json';
  final retFile = File(retPath);
  if (retFile.existsSync()) retFile.deleteSync();
  File(srcPath).writeAsStringSync(buildHarness(code, meta, testCase));

  final dartBin = File('/opt/dart/dart-sdk/bin/dartvm').existsSync() ? '/opt/dart/dart-sdk/bin/dartvm' : 'dart';
  final proc = await Process.start(
    dartBin,
    ['--enable-vm-service=0', '--disable-service-auth-codes', '--pause-isolates-on-start', srcPath],
  );

  final outBuf = StringBuffer();
  final errBuf = StringBuffer();
  var outCursor = 0;
  String drainStdout() {
    final s = outBuf.toString();
    if (outCursor >= s.length) return '';
    final d = s.substring(outCursor);
    outCursor = s.length;
    return d.length > 65536 ? d.substring(0, 65536) : d;
  }

  final wsUriCompleter = Completer<String>();
  proc.stdout.transform(utf8.decoder).transform(const LineSplitter()).listen((l) {
    final m = RegExp(r'The Dart VM service is listening on (http://\S+)').firstMatch(l);
    if (m != null && !wsUriCompleter.isCompleted) {
      var u = m.group(1)!;
      if (u.endsWith('/')) u = u.substring(0, u.length - 1);
      wsUriCompleter.complete(u.replaceFirst('http://', 'ws://') + '/ws');
    } else if (!l.startsWith('The Dart DevTools')) {
      outBuf.writeln(l);
    }
  });
  proc.stderr.transform(utf8.decoder).transform(const LineSplitter()).listen((l) {
    if (l.contains('Failed to start Dart Development Service')) return;
    errBuf.writeln(l);
  });

  String? wsUri;
  try {
    wsUri = await Future.any([
      wsUriCompleter.future,
      proc.exitCode.then((_) => null),
    ]);
  } catch (_) {}

  if (wsUri == null) {
    await proc.exitCode;
    emit({'event': 'exited', 'returnValue': null, 'stdout': drainStdout(), 'error': errBuf.toString().trim()});
    return;
  }

  WebSocket ws;
  try {
    ws = await WebSocket.connect(wsUri);
  } catch (e) {
    await proc.exitCode;
    final err = errBuf.toString().trim();
    emit({'event': 'exited', 'returnValue': null, 'stdout': drainStdout(), 'error': err.isNotEmpty ? err : 'VM service connect failed: $e'});
    return;
  }
  final client = VmServiceClient(ws);
  await client.call('streamListen', {'streamId': 'Debug'});
  await client.call('streamListen', {'streamId': 'Isolate'});

  final vmInfo = await client.call('getVM');
  final isolates = (vmInfo['isolates'] as List?) ?? [];
  final isolateId = (isolates.first as Map)['id'] as String;
  final scriptUri = 'file://$srcPath';
  final activeBpIds = <String>[];

  Future<void> syncBreakpoints(Set<int> lines) async {
    for (final id in activeBpIds) {
      try { await client.call('removeBreakpoint', {'isolateId': isolateId, 'breakpointId': id}); } catch (_) {}
    }
    activeBpIds.clear();
    for (final ln in lines) {
      try {
        final bp = await client.call('addBreakpointWithScriptUri', {
          'isolateId': isolateId,
          'scriptUri': scriptUri,
          'line': ln + harnessLineOffset,
        });
        if (bp['id'] is String) activeBpIds.add(bp['id'] as String);
      } catch (_) {}
    }
  }

  await syncBreakpoints(bps);

  // Listen for Debug pause events and IsolateExit / process exit
  final pauseQueue = StreamController<Map<String, dynamic>>();
  proc.exitCode.then((_) {
    if (!pauseQueue.isClosed) pauseQueue.close();
  });
  client.events.listen((ev) {
    final event = (ev['event'] as Map?)?.cast<String, dynamic>();
    if (event == null) return;
    final kind = event['kind'] as String?;
    if (kind == 'PauseBreakpoint' || kind == 'PauseInterrupted' || kind == 'PauseException') {
      pauseQueue.add(event);
    } else if (kind == 'PauseExit' || kind == 'IsolateExit') {
      if (!pauseQueue.isClosed) pauseQueue.close();
    }
  }, onDone: () {
    if (!pauseQueue.isClosed) pauseQueue.close();
  });

  await client.call('resume', {'isolateId': isolateId});

  var aborted = false;
  await for (final ev in pauseQueue.stream) {
    final topFrame = (ev['topFrame'] as Map?)?.cast<String, dynamic>();
    var lineNo = 0;
    var funcName = '<unknown>';
    final locals = <String, dynamic>{};

    if (topFrame != null) {
      funcName = ((topFrame['function'] as Map?)?['name'] as String?) ?? '<unknown>';
      final loc = (topFrame['location'] as Map?)?.cast<String, dynamic>();
      if (loc != null) {
        lineNo = ((loc['line'] as num?)?.toInt() ?? 0) - harnessLineOffset;
      }
      final vars = (topFrame['vars'] as List?) ?? [];
      for (final v in vars) {
        final vm = (v as Map).cast<String, dynamic>();
        final name = vm['name'] as String? ?? '';
        if (name.isEmpty || name == 'this' || name.startsWith('_lc')) continue;
        locals[name] = await summarizeVmValue(client, isolateId, (vm['value'] as Map?)?.cast<String, dynamic>());
      }
    }

    emit({
      'event': 'stopped',
      'line': lineNo,
      'function': funcName,
      'locals': locals,
      'stdout': drainStdout(),
    });

    while (await cmdQueue.hasNext) {
      final raw = (await cmdQueue.next).trim();
      if (raw.isEmpty) continue;
      final cmsg = (jsonDecode(raw) as Map).cast<String, dynamic>();
      if (cmsg['breakpoints'] is List) {
        await syncBreakpoints((cmsg['breakpoints'] as List).map((e) => (e as num).toInt()).toSet());
      }
      final c = cmsg['cmd'] as String? ?? '';
      if (c == 'continue') {
        await client.call('resume', {'isolateId': isolateId});
        break;
      } else if (c == 'stepOver') {
        await client.call('resume', {'isolateId': isolateId, 'step': 'Over'});
        break;
      } else if (c == 'stepInto') {
        await client.call('resume', {'isolateId': isolateId, 'step': 'Into'});
        break;
      } else if (c == 'stepOut') {
        await client.call('resume', {'isolateId': isolateId, 'step': 'Out'});
        break;
      } else if (c == 'eval') {
        final expr = cmsg['expr'] as String? ?? '';
        try {
          final res = await client.call('evaluateInFrame', {
            'isolateId': isolateId,
            'frameIndex': 0,
            'expression': expr,
          });
          emit({'event': 'evalResult', 'value': await summarizeVmValue(client, isolateId, res)});
        } catch (e) {
          emit({'event': 'evalResult', 'error': e.toString()});
        }
      } else if (c == 'quit') {
        aborted = true;
        proc.kill();
        break;
      }
    }
    if (aborted) break;
  }

  try { await client.close(); } catch (_) {}
  final exitCode = await proc.exitCode;
  if (aborted) return;

  dynamic retVal;
  if (retFile.existsSync()) {
    try { retVal = jsonDecode(retFile.readAsStringSync()); } catch (_) {}
  }
  final err = errBuf.toString().trim();
  emit({
    'event': 'exited',
    'returnValue': retVal,
    'stdout': drainStdout(),
    'error': exitCode != 0 ? (err.isNotEmpty ? err : 'Exited with code $exitCode') : (err.isNotEmpty ? err : null),
  });
}
