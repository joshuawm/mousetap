// SPDX-License-Identifier: Apache-2.0
// Resident Dart debug daemon for LeetCode problems (in-process dartvm + Isolate.spawnUri + native VM Service).
// Runs inside a single resident `dartvm --enable-vm-service=0 --disable-service-auth-codes --no-dds` process
// so kernel_service and vm_platform_strong.dill stay warm in RAM across runs (~4s vs ~48s cold subprocess).
// Protocol: line-delimited JSON over stdin/stdout.
// Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
// Events:   ready, stopped, evalResult, exited, error.

import 'dart:async';
import 'dart:convert';
import 'dart:developer' as dev;
import 'dart:io';
import 'dart:isolate';

void emit(Map<String, dynamic> obj) {
  stdout.writeln(jsonEncode(obj));
}

const int harnessLineOffset = 4;

String dartLiteral(String value) => jsonEncode(value).replaceAll(r'$', r'\$');

String designDriver(Map plan) {
  final name = plan['className'];
  final driver = StringBuffer('late $name instance; final out = <dynamic>[];\n');
  for (final call in plan['calls']) {
    final params = (call['args'] as List).map((arg) =>
      '_lcDeser(${dartLiteral(arg["raw"])}, ${dartLiteral(arg["type"])})').join(', ');
    if (call['ctor']) {
      driver.writeln('instance = $name($params); out.add(null);');
    } else {
      final expr = 'instance.${call["method"]}($params)';
      driver.writeln(call['returns'] == 'void' ? '$expr; out.add(null);' : 'out.add(_lcSer($expr));');
    }
  }
  return driver.toString();
}

String buildHarness(String userCode, Map<String, dynamic> meta, String testCase, String retPath) {
  final fnName = meta['name'] as String? ?? 'solve';
  final params = (meta['params'] as List?)?.cast<Map<String, dynamic>>() ?? [];
  final retType = (meta['return'] as Map?)?['type'] as String? ?? 'void';
  final rawLines = testCase.split('\n').where((l) => l.trim().isNotEmpty).toList();

  final argExprs = <String>[];
  for (var i = 0; i < params.length; i++) {
    final pType = params[i]['type'] as String? ?? 'integer';
    final raw = i < rawLines.length ? rawLines[i].trim() : 'null';
    final lit = dartLiteral(raw);
    argExprs.add('_lcDeser($lit, ${jsonEncode(pType)})');
  }

  // Dart requires import directives at the top of the file (4 lines -> harnessLineOffset = 4).
  final invocation = 'Solution().$fnName(${argExprs.join(', ')})';
  final driver = meta['design'] is Map ? designDriver(meta['design']) :
      retType == 'void' ? '$invocation; final out = null;' : 'final out = _lcSer($invocation);';
  final buf = StringBuffer();
  buf.writeln("import 'dart:async' as _lc_async;");
  buf.writeln("import 'dart:convert' as _lc_conv;");
  buf.writeln("import 'dart:io' as _lc_io;");
  buf.writeln("import 'dart:isolate' as _lc_iso;");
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

void main(List<String> args, _lc_iso.SendPort outPort) {
  _lc_async.runZoned(() {
    $driver
    _lc_io.File(${jsonEncode(retPath)}).writeAsStringSync(_lc_conv.jsonEncode(out));
  }, zoneSpecification: _lc_async.ZoneSpecification(
    print: (self, parent, zone, line) {
      outPort.send(line);
    },
  ));
}
''');
  return buf.toString();
}

class VmServiceClient {
  final WebSocket ws;
  int _nextId = 1;
  bool _closed = false;
  final Map<int, Completer<Map<String, dynamic>>> _pending = {};
  final StreamController<Map<String, dynamic>> _events = StreamController.broadcast();

  bool get isClosed => _closed;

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
      _closed = true;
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

  Future<void> close() {
    _closed = true;
    return ws.close();
  }
}

VmServiceClient? _sharedClient;

Future<VmServiceClient> getVmServiceClient() async {
  if (_sharedClient != null && !_sharedClient!.isClosed) return _sharedClient!;
  final info = await dev.Service.getInfo();
  final wsUri = info.serverWebSocketUri;
  if (wsUri == null) {
    throw StateError('Dart VM service is not enabled (start dartvm with --enable-vm-service=0 --disable-service-auth-codes --no-dds)');
  }
  final ws = await WebSocket.connect(wsUri.toString());
  final client = VmServiceClient(ws);
  await client.call('streamListen', {'streamId': 'Debug'});
  await client.call('streamListen', {'streamId': 'Isolate'});
  _sharedClient = client;
  return client;
}

final refs = <int, Map<String, dynamic>>{};
int nextRef = 0;

Future<Map<String, dynamic>> summarizeVmValue(VmServiceClient client, String isolateId, Map<String, dynamic>? val, [int depth = 0]) async {
  final preview = await previewValue(client, isolateId, val, depth, 0, 32);
  final items = preview['items'] ?? preview['entries'];
  if (val != null && val['id'] is String && items is List && items.length < preview['len']) {
    refs[++nextRef] = val;
    preview['ref'] = nextRef;
  }
  return preview;
}

Future<Map<String, dynamic>> previewValue(VmServiceClient client, String isolateId, Map<String, dynamic>? val, int depth, int offset, int count) async {
  if (val == null) return {'k': 'null'};
  final kind = val['kind'] as String?;
  final vs = val['valueAsString'] as String?;
  final cls = (val['class'] as Map?)?['name'] as String?;
  switch (kind) {
    case 'Null': return {'k': 'null'};
    case 'Bool': return {'k': 'bool', 'v': vs == 'true'};
    case 'Int': return {'k': 'int', 'v': vs ?? '0'};
    case 'Double':
      if (vs == 'NaN') return {'k': 'float', 'v': 'NaN'};
      if (vs == 'Infinity') return {'k': 'float', 'v': 'Inf'};
      if (vs == '-Infinity') return {'k': 'float', 'v': '-Inf'};
      return {'k': 'float', 'v': double.tryParse(vs ?? '') ?? 0.0};
    case 'String':
      final s = vs ?? '';
      return s.length > 256 ? {'k': 'str', 'v': s.substring(0, 256), 'len': s.length, 'trunc': true} : {'k': 'str', 'v': s};
    case 'List':
      final totalLen = (val['length'] as num?)?.toInt() ?? 0;
      if (depth < 3 && val['id'] is String) {
        try {
          final obj = await client.call('getObject', {
            'isolateId': isolateId,
            'objectId': val['id'],
            'offset': offset,
            'count': count,
          });
          final elems = (obj['elements'] as List?) ?? [];
          final out = <dynamic>[];
          for (final e in elems) {
            out.add(await summarizeVmValue(client, isolateId, (e as Map?)?.cast<String, dynamic>(), depth + 1));
          }
          final len = (obj['length'] as num?)?.toInt() ?? out.length;
          return {'k': 'seq', 't': cls ?? 'List', 'len': len, 'items': out};
        } catch (_) {}
      }
      return {'k': 'seq', 't': cls ?? 'List', 'len': totalLen, 'items': []};
    case 'Map':
      final totalLen = (val['length'] as num?)?.toInt() ?? 0;
      if (depth < 3 && val['id'] is String) {
        try {
          final obj = await client.call('getObject', {
            'isolateId': isolateId,
            'objectId': val['id'],
            'offset': offset,
            'count': count,
          });
          final assoc = (obj['associations'] as List?) ?? [];
          final entries = <dynamic>[];
          for (final pair in assoc) {
            final pm = (pair as Map).cast<String, dynamic>();
            final k = await summarizeVmValue(client, isolateId, (pm['key'] as Map?)?.cast<String, dynamic>(), depth + 1);
            final v = await summarizeVmValue(client, isolateId, (pm['value'] as Map?)?.cast<String, dynamic>(), depth + 1);
            entries.add([k, v]);
          }
          final len = (obj['length'] as num?)?.toInt() ?? entries.length;
          return {'k': 'map', 't': cls ?? 'Map', 'len': len, 'entries': entries};
        } catch (_) {}
      }
      return {'k': 'map', 't': cls ?? 'Map', 'len': totalLen, 'entries': []};
    case 'Set':
      final totalLen = (val['length'] as num?)?.toInt() ?? 0;
      if (depth < 3 && val['id'] is String) {
        try {
          final obj = await client.call('getObject', {
            'isolateId': isolateId,
            'objectId': val['id'],
            'offset': offset,
            'count': count,
          });
          final elems = (obj['elements'] as List?) ?? [];
          final out = <dynamic>[];
          for (final e in elems) {
            out.add(await summarizeVmValue(client, isolateId, (e as Map?)?.cast<String, dynamic>(), depth + 1));
          }
          final len = (obj['length'] as num?)?.toInt() ?? out.length;
          return {'k': 'set', 't': cls ?? 'Set', 'len': len, 'items': out};
        } catch (_) {}
      }
      return {'k': 'set', 't': cls ?? 'Set', 'len': totalLen, 'items': []};
    default:
      if (depth < 3 && val['id'] is String && kind == 'PlainInstance') {
        try {
          final obj = await client.call('getObject', {'isolateId': isolateId, 'objectId': val['id']});
          final rawFields = (obj['fields'] as List?) ?? [];
          final fields = <dynamic>[];
          for (final f in rawFields) {
            if (fields.length >= 32) break;
            final fm = (f as Map).cast<String, dynamic>();
            final fname = ((fm['decl'] as Map?)?['name'] as String?) ?? '?';
            final fval = await summarizeVmValue(client, isolateId, (fm['value'] as Map?)?.cast<String, dynamic>(), depth + 1);
            fields.add([fname, fval]);
          }
          if (fields.isNotEmpty) return {'k': 'struct', 't': cls ?? 'Object', 'fields': fields};
        } catch (_) {}
      }
      if (vs != null) return {'k': 'raw', 't': cls ?? kind ?? 'Object', 'text': vs};
      final len = val['length'];
      if (len != null) return {'k': 'raw', 't': cls ?? kind ?? 'Object', 'text': '<${cls ?? kind} length=$len>'};
      return {'k': 'raw', 't': cls ?? kind ?? 'Object', 'text': '<${cls ?? kind ?? 'Object'}>'};
  }
}

int _runSeq = 0;

Future<void> main() async {
  // Ensure VM Service is up before signalling ready.
  await dev.Service.getInfo();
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

    try {
      await handleStart(msg, cmdQueue);
    } finally {
      refs.clear();
    }
  }
  try { await _sharedClient?.close(); } catch (_) {}
  exit(0);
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

  final seq = ++_runSeq;
  final debugName = 'lc_run_$seq';
  final srcPath = '/tmp/$debugName.dart';
  final retPath = '/tmp/lc_ret_$seq.json';
  final srcFile = File(srcPath);
  final retFile = File(retPath);
  if (retFile.existsSync()) retFile.deleteSync();
  srcFile.writeAsStringSync(buildHarness(code, meta, testCase, retPath));

  final outBuf = StringBuffer();
  var outCursor = 0;
  String drainStdout() {
    final s = outBuf.toString();
    if (outCursor >= s.length) return '';
    final d = s.substring(outCursor);
    outCursor = s.length;
    return d.length > 65536 ? d.substring(0, 65536) : d;
  }

  final outPort = ReceivePort();
  final exitPort = ReceivePort();
  final errPort = ReceivePort();
  final errors = <String>[];

  outPort.listen((line) {
    outBuf.writeln(line.toString());
  });
  errPort.listen((errMsg) {
    if (errMsg is List && errMsg.isNotEmpty) {
      errors.add(errMsg[0].toString());
    } else {
      errors.add(errMsg.toString());
    }
  });

  final exitCompleter = Completer<void>();
  exitPort.listen((_) {
    if (!exitCompleter.isCompleted) exitCompleter.complete();
  });

  Isolate iso;
  try {
    iso = await Isolate.spawnUri(
      Uri.file(srcPath),
      const [],
      outPort.sendPort,
      paused: true,
      errorsAreFatal: true,
      onExit: exitPort.sendPort,
      onError: errPort.sendPort,
      debugName: debugName,
    );
  } catch (e) {
    outPort.close();
    exitPort.close();
    errPort.close();
    try { srcFile.deleteSync(); } catch (_) {}
    emit({
      'event': 'exited',
      'returnValue': null,
      'stdout': '',
      'error': e.toString().trim(),
    });
    return;
  }

  VmServiceClient client;
  try {
    client = await getVmServiceClient();
  } catch (e) {
    iso.kill(priority: Isolate.immediate);
    outPort.close();
    exitPort.close();
    errPort.close();
    try { srcFile.deleteSync(); } catch (_) {}
    emit({'event': 'exited', 'returnValue': null, 'stdout': '', 'error': 'VM service connect failed: $e'});
    return;
  }

  // Locate the newly spawned isolate by its unique debugName.
  String? isolateId;
  for (var attempt = 0; attempt < 20; attempt++) {
    final vmInfo = await client.call('getVM');
    final isolates = (vmInfo['isolates'] as List?) ?? [];
    for (final it in isolates) {
      final m = (it as Map).cast<String, dynamic>();
      if (m['name'] == debugName) {
        isolateId = m['id'] as String?;
        break;
      }
    }
    if (isolateId != null) break;
    await Future.delayed(const Duration(milliseconds: 20));
  }

  if (isolateId == null) {
    iso.kill(priority: Isolate.immediate);
    outPort.close();
    exitPort.close();
    errPort.close();
    try { srcFile.deleteSync(); } catch (_) {}
    emit({'event': 'exited', 'returnValue': null, 'stdout': '', 'error': 'Could not locate spawned Dart isolate'});
    return;
  }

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

  final pauseQueue = StreamController<Map<String, dynamic>>();
  exitCompleter.future.then((_) {
    if (!pauseQueue.isClosed) pauseQueue.close();
  });

  final sub = client.events.listen((ev) {
    final event = (ev['event'] as Map?)?.cast<String, dynamic>();
    if (event == null) return;
    final evIsoId = (event['isolate'] as Map?)?['id'] as String?;
    if (evIsoId != isolateId) return;
    final kind = event['kind'] as String?;
    if (kind == 'PauseBreakpoint' || kind == 'PauseInterrupted' || kind == 'PauseException') {
      if (!pauseQueue.isClosed) pauseQueue.add(event);
    } else if (kind == 'PauseExit' || kind == 'IsolateExit') {
      if (!pauseQueue.isClosed) pauseQueue.close();
    }
  });

  // Pause on exceptions to capture a crash snapshot inside user code before runZoned unwinds.
  try {
    await client.call('setIsolatePauseMode', {
      'isolateId': isolateId,
      'exceptionPauseMode': 'All',
    });
  } catch (_) {}

  // Resume the paused isolate to begin execution.
  iso.resume(iso.pauseCapability!);

  var aborted = false;
  Map<String, dynamic>? crashSnap;
  await for (final ev in pauseQueue.stream) {
    final kind = ev['kind'] as String?;
    refs.clear();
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

    if (kind == 'PauseException') {
      Map<String, dynamic>? userFrame;
      try {
        final stackRes = await client.call('getStack', {'isolateId': isolateId});
        final frames = (stackRes['frames'] as List?) ?? [];
        final userLines = code.split('\n').length;
        for (final f in frames) {
          final fm = (f as Map).cast<String, dynamic>();
          final fn = ((fm['function'] as Map?)?['name'] as String?) ?? '';
          if (fn == 'main' || fn.startsWith('_lc')) continue;
          final loc = (fm['location'] as Map?)?.cast<String, dynamic>();
          final sc = (loc?['script'] as Map?)?.cast<String, dynamic>();
          final uri = sc?['uri'] as String? ?? '';
          if (uri == scriptUri || uri.endsWith('/${srcFile.uri.pathSegments.last}')) {
            final ln = ((loc?['line'] as num?)?.toInt() ?? 0) - harnessLineOffset;
            if (ln >= 1 && ln <= userLines) {
              userFrame = fm;
              break;
            }
          }
        }
      } catch (_) {}
      if (userFrame != null) {
        final fn = ((userFrame['function'] as Map?)?['name'] as String?) ?? '<unknown>';
        final loc = (userFrame['location'] as Map?)?.cast<String, dynamic>();
        final ln = ((loc?['line'] as num?)?.toInt() ?? 0) - harnessLineOffset;
        final crashLocals = <String, dynamic>{};
        final vars = (userFrame['vars'] as List?) ?? [];
        for (final v in vars) {
          final vm = (v as Map).cast<String, dynamic>();
          final name = vm['name'] as String? ?? '';
          if (name.isEmpty || name == 'this' || name.startsWith('_lc')) continue;
          crashLocals[name] = await summarizeVmValue(client, isolateId, (vm['value'] as Map?)?.cast<String, dynamic>());
        }
        crashSnap = {
          'line': ln,
          'function': fn,
          'locals': crashLocals,
        };
      }
      try {
        await client.call('resume', {'isolateId': isolateId});
      } catch (_) {}
      continue;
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
      } else if (c == 'expand') {
        final value = refs[cmsg['ref']];
        final reply = <String, dynamic>{'event': 'expandResult', 'ref': cmsg['ref'], 'reqId': cmsg['reqId']};
        if (value == null) {
          reply['error'] = 'Invalid ref';
        } else {
          final start = (cmsg['start'] as int? ?? 0).clamp(0, 0x7fffffff).toInt();
          final count = (cmsg['count'] as int? ?? 32).clamp(1, 128).toInt();
          reply['value'] = await previewValue(client, isolateId, value, 0, start, count);
        }
        emit(reply);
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
      } else if (c == 'stop' || c == 'quit') {
        aborted = true;
        iso.kill(priority: Isolate.immediate);
        break;
      }
    }
    if (aborted) break;
  }

  await sub.cancel();
  await exitCompleter.future.timeout(const Duration(seconds: 5), onTimeout: () {});
  // Let any final print/error port messages drain.
  await Future.delayed(const Duration(milliseconds: 10));
  outPort.close();
  exitPort.close();
  errPort.close();

  dynamic retVal;
  if (retFile.existsSync()) {
    try { retVal = jsonDecode(retFile.readAsStringSync()); } catch (_) {}
    try { retFile.deleteSync(); } catch (_) {}
  }
  try { srcFile.deleteSync(); } catch (_) {}

  if (aborted) {
    emit({'event': 'cancelled'});
    return;
  }

  final err = errors.join('\n').trim();
  final exitEv = <String, dynamic>{
    'event': 'exited',
    'returnValue': retVal,
    'stdout': drainStdout(),
    'error': err.isNotEmpty ? err : null,
  };
  if (err.isNotEmpty && crashSnap != null) {
    exitEv['line'] = crashSnap['line'];
    final fn = crashSnap['function'] as String?;
    if (fn != null && fn.isNotEmpty) exitEv['function'] = fn;
    exitEv['locals'] = crashSnap['locals'];
  }
  emit(exitEv);
}
