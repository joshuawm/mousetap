// SPDX-License-Identifier: Apache-2.0
// Resident Dart debug daemon for LeetCode problems.
// Protocol: line-delimited JSON over stdin/stdout.

import 'dart:async';
import 'dart:convert';
import 'dart:developer' as dev;
import 'dart:io';
import 'dart:isolate';

void emit(Map<String, dynamic> obj) {
  stdout.writeln(jsonEncode(obj));
}

const int harnessLineOffset = 3;

String dartLiteral(String value) => jsonEncode(value).replaceAll(r'$', r'\$');

String designDriver(Map plan, List<String> inputs) {
  final name = plan['className'];
  final driver = StringBuffer('late $name instance; final out = <dynamic>[];\n');
  for (final call in plan['calls']) {
    final params = (call['args'] as List).map((arg) {
      inputs.add(arg['raw'] as String);
      return '_lcDeser(_lcInputs[${inputs.length - 1}], ${dartLiteral(arg["type"])})';
    }).join(', ');
    if (call['ctor']) {
      driver.writeln('instance = $name($params); out.add(null);');
    } else {
      final expr = 'instance.${call["method"]}($params)';
      driver.writeln(call['returns'] == 'void' ? '$expr; out.add(null);' : 'out.add(_lcSer($expr));');
    }
  }
  return driver.toString();
}

String functionDriver(Map<String, dynamic> meta, String testCase, List<String> inputs) {
  final fnName = meta['name'] as String? ?? 'solve';
  final params = (meta['params'] as List?)?.cast<Map<String, dynamic>>() ?? [];
  final retType = (meta['return'] as Map?)?['type'] as String? ?? 'void';
  final rawLines = testCase.split('\n').where((l) => l.trim().isNotEmpty).toList();

  final argExprs = <String>[];
  for (var i = 0; i < params.length; i++) {
    final pType = params[i]['type'] as String? ?? 'integer';
    final raw = i < rawLines.length ? rawLines[i].trim() : 'null';
    inputs.add(raw);
    argExprs.add('_lcDeser(_lcInputs[$i], ${dartLiteral(pType)})');
  }

  final invocation = 'Solution().$fnName(${argExprs.join(', ')})';
  return retType == 'void' ? '$invocation; final out = null;' : 'final out = _lcSer($invocation);';
}

String buildHarness(String userCode, Map<String, dynamic> meta, String testCase, List<String> inputs) {
  final driver = meta['design'] is Map
      ? designDriver(meta['design'], inputs)
      : functionDriver(meta, testCase, inputs);
  final buf = StringBuffer();
  buf.writeln("import 'dart:async' as _lc_async;");
  buf.writeln("import 'dart:convert' as _lc_conv;");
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
      for (var head = 0; head < q.length && idx < v.length; head++) {
        final cur = q[head];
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
  if (v is double && !v.isFinite) throw _lc_conv.JsonUnsupportedObjectError(v);
  if (v == null || v is bool || v is int || v is double || v is String) return v;
  if (v is ListNode) {
    final out = <dynamic>[];
    ListNode? cur = v;
    final seen = Set<ListNode>.identity();
    while (cur != null) {
      if (!seen.add(cur)) { out.add('<cycle>'); break; }
      if (seen.length > 100000) throw StateError('ListNode result exceeds node limit');
      out.add(cur.val);
      cur = cur.next;
    }
    return out;
  }
  if (v is TreeNode) {
    final out = <dynamic>[];
    final q = <TreeNode?>[v];
    final seen = Set<TreeNode>.identity();
    for (var head = 0; head < q.length; head++) {
      final cur = q[head];
      if (cur == null) { out.add(null); continue; }
      if (!seen.add(cur)) { out.add('<cycle>'); continue; }
      if (seen.length > 100000) throw StateError('TreeNode result exceeds node limit');
      out.add(cur.val); q.add(cur.left); q.add(cur.right);
    }
    while (out.isNotEmpty && out.last == null) out.removeLast();
    return out;
  }
  if (v is List) return v.map(_lcSer).toList();
  return v.toString();
}

void _lcRun(List message) {
  final _lcInputs = message[0] as List;
  final outPort = message[1] as _lc_iso.SendPort;
  _lc_async.runZoned(() {
    $driver
    outPort.send({'result': out});
  }, zoneSpecification: _lc_async.ZoneSpecification(
    print: (self, parent, zone, line) {
      outPort.send(line);
    },
  ));
}

void main(List<String> args, _lc_iso.SendPort ready) {
  final requests = _lc_iso.ReceivePort();
  ready.send(requests.sendPort);
  requests.listen((request) async {
    final reply = request[0] as _lc_iso.SendPort;
    final events = request[2] as _lc_iso.SendPort;
    try {
      final worker = await _lc_iso.Isolate.spawn(_lcRun, [request[1], events],
          paused: true, errorsAreFatal: true, onError: events, onExit: events,
          debugName: request[3]);
      reply.send([worker.controlPort, worker.pauseCapability, worker.terminateCapability]);
    } catch (error) {
      reply.send(error.toString());
    }
  });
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
    }, onError: _disconnect, onDone: () => _disconnect('WebSocket closed'), cancelOnError: true);
  }

  void _disconnect(Object error) {
    _closed = true;
    for (final pending in _pending.values) {
      pending.completeError(error);
    }
    _pending.clear();
    _events.close();
  }

  Stream<Map<String, dynamic>> get events => _events.stream;

  Future<Map<String, dynamic>> call(String method, [Map<String, dynamic>? params]) async {
    if (_closed) throw StateError('VM service disconnected');
    final id = _nextId++;
    final c = Completer<Map<String, dynamic>>();
    _pending[id] = c;
    try {
      ws.add(jsonEncode({'jsonrpc': '2.0', 'id': id.toString(), 'method': method, 'params': params ?? {}}));
      return await c.future.timeout(const Duration(seconds: 10));
    } finally {
      _pending.remove(id);
    }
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
  try {
    await client.call('streamListen', {'streamId': 'Debug'});
  } catch (_) {
    await client.close();
    rethrow;
  }
  _sharedClient = client;
  return client;
}

final refs = <int, Map<String, dynamic>>{};
int nextRef = 0;

Future<Map<String, dynamic>> summarizeVmValue(VmServiceClient client, String isolateId, Map<String, dynamic>? val, [int depth = 0]) async {
  final preview = await previewValue(client, isolateId, val, depth, 0, 32);
  final items = preview['items'] ?? preview['entries'] ?? preview['fields'];
  if (val != null && val['id'] is String && items is List && items.length < preview['len']) {
    refs[++nextRef] = val;
    preview['ref'] = nextRef;
  }
  return preview;
}

Future<Map<String, dynamic>> readFields(VmServiceClient client, String isolateId, Map<String, dynamic> instance) async {
  final obj = await client.call('getObject', {'isolateId': isolateId, 'objectId': instance['id']});
  return {
    for (final field in (obj['fields'] as List?) ?? [])
      if (field['decl']?['name'] != null) field['decl']['name'] as String: field['value']
  };
}

Future<Map<String, dynamic>> listPreview(VmServiceClient client, String isolateId, Map<String, dynamic> root) async {
  final nodes = <dynamic>[];
  Map<String, dynamic>? current = root;
  while (current != null && current['kind'] != 'Null' && nodes.length < 64) {
    final fields = await readFields(client, isolateId, current);
    nodes.add(await summarizeVmValue(client, isolateId, fields['val']));
    current = (fields['next'] as Map?)?.cast<String, dynamic>();
  }
  return {
    'k': 'list', 'nodes': nodes, 'val': nodes.first,
    if (current != null && current['kind'] != 'Null') 'trunc': true,
  };
}

Future<Map<String, dynamic>> treePreview(VmServiceClient client, String isolateId, Map<String, dynamic> root) async {
  final queue = <dynamic>[root];
  final nodes = <dynamic>[];
  for (var index = 0; index < queue.length && nodes.length < 64; index++) {
    final node = queue[index];
    if (node == null || node['kind'] == 'Null') {
      nodes.add(null);
      continue;
    }
    final fields = await readFields(client, isolateId, node);
    nodes.add(await summarizeVmValue(client, isolateId, fields['val']));
    queue.addAll([fields['left'], fields['right']]);
  }
  while (nodes.isNotEmpty && nodes.last == null) {
    nodes.removeLast();
  }
  return {'k': 'tree', 'val': nodes.first, 'nodes': nodes};
}

Future<Map<String, dynamic>> frameLocals(VmServiceClient client, String isolateId, Map<String, dynamic> frame) async {
  final locals = <String, dynamic>{};
  for (final variable in (frame['vars'] as List?) ?? []) {
    final name = variable['name'] as String? ?? '';
    if (name.isEmpty || name.startsWith('_lc')) continue;
    final value = (variable['value'] as Map?)?.cast<String, dynamic>();
    if (name == 'this') {
      if (value == null || value['id'] == null) continue;
      try {
        final fields = await readFields(client, isolateId, value);
        for (final field in fields.entries) {
          locals['this.${field.key}'] = await summarizeVmValue(client, isolateId, field.value);
        }
      } catch (_) {}
    } else {
      locals[name] = await summarizeVmValue(client, isolateId, value);
    }
  }
  return locals;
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
          if (cls == 'TreeNode') return await treePreview(client, isolateId, val);
          if (cls == 'ListNode') return await listPreview(client, isolateId, val);
          final rawFields = await readFields(client, isolateId, val);
          final fields = <dynamic>[];
          for (final field in rawFields.entries.skip(offset).take(count)) {
            fields.add([field.key, await summarizeVmValue(client, isolateId, field.value, depth + 1)]);
          }
          if (fields.isNotEmpty) return {'k': 'struct', 't': cls ?? 'Object', 'len': rawFields.length, 'fields': fields};
        } catch (_) {}
      }
      if (vs != null) return {'k': 'raw', 't': cls ?? kind ?? 'Object', 'text': vs};
      final len = val['length'];
      if (len != null) return {'k': 'raw', 't': cls ?? kind ?? 'Object', 'text': '<${cls ?? kind} length=$len>'};
      return {'k': 'raw', 't': cls ?? kind ?? 'Object', 'text': '<${cls ?? kind ?? 'Object'}>'};
  }
}

int _runSeq = 0;

class DartProgram {
  final String source;
  final File file;
  final Isolate loader;
  final SendPort requests;

  DartProgram(this.source, this.file, this.loader, this.requests);

  static Future<DartProgram> compile(String source) async {
    final file = File('/tmp/lc_program_$_runSeq.dart');
    final ready = ReceivePort();
    Isolate? loader;
    try {
      file.writeAsStringSync(source);
      loader = await Isolate.spawnUri(file.uri, const [], ready.sendPort,
          onError: ready.sendPort, onExit: ready.sendPort, debugName: 'lc_loader_$_runSeq');
      final port = await ready.first.timeout(const Duration(seconds: 10));
      if (port is! SendPort) throw StateError('Dart program failed to load: $port');
      return DartProgram(source, file, loader, port);
    } catch (_) {
      loader?.kill(priority: Isolate.immediate);
      if (file.existsSync()) file.deleteSync();
      rethrow;
    } finally {
      ready.close();
    }
  }

  Future<Isolate> spawn(List<String> inputs, SendPort events) async {
    final reply = ReceivePort();
    try {
      requests.send([reply.sendPort, inputs, events, 'lc_run_$_runSeq']);
      final handle = await reply.first.timeout(const Duration(seconds: 5));
      if (handle is! List) throw StateError('Dart worker failed to start: $handle');
      return Isolate(handle[0], pauseCapability: handle[1], terminateCapability: handle[2]);
    } finally {
      reply.close();
    }
  }

  void dispose() {
    loader.kill(priority: Isolate.immediate);
    if (file.existsSync()) file.deleteSync();
  }
}

DartProgram? _program;

class DebugRun {
  final queue = StreamController<Map<String, dynamic>>();
  final events = ReceivePort();
  final exited = Completer<void>();
  StreamSubscription<Map<String, dynamic>>? subscription;
  Isolate? worker;
  bool cancelled = false;
  bool failed = false;

  void cancel() {
    cancelled = true;
    if (!exited.isCompleted) worker?.kill(priority: Isolate.immediate);
    queue.close();
  }

  Future<void> execute(Map<String, dynamic> msg) async {
    Map<String, dynamic>? result;
    try {
      result = await handleStart(msg, this);
    } catch (error) {
      result = {'event': 'exited', 'returnValue': null, 'stdout': '', 'error': error.toString().trim()};
    } finally {
      refs.clear();
      queue.close();
      try {
        if (worker != null && !exited.isCompleted) {
          worker!.kill(priority: Isolate.immediate);
          await exited.future.timeout(const Duration(seconds: 5));
        }
      } finally {
        events.close();
        await subscription?.cancel();
        if (msg['discardProgram'] == true) {
          _program?.dispose();
          _program = null;
        }
      }
    }
    if (!cancelled && result != null) emit(result);
  }
}

Future<void> main() async {
  // Ensure VM Service is up before signalling ready.
  await dev.Service.getInfo();
  emit({'event': 'ready'});

  DebugRun? active;
  Future<void>? pending;
  await for (final raw in stdin.transform(utf8.decoder).transform(const LineSplitter())) {
    final line = raw.trim();
    if (line.isEmpty) continue;
    Map<String, dynamic> msg;
    try {
      msg = (jsonDecode(line) as Map).cast<String, dynamic>();
    } catch (e) {
      emit({'event': 'error', 'message': 'Invalid JSON: $e'});
      continue;
    }
    final cmd = msg['cmd'] as String? ?? '';
    if (cmd == 'stop' || cmd == 'quit') {
      active?.cancel();
      await pending;
      if (cmd == 'quit') break;
      if (active?.failed != true) emit({'event': 'cancelled'});
    } else if (cmd == 'start') {
      await pending;
      final run = DebugRun();
      active = run;
      pending = run.execute(msg).catchError((Object error) {
        run.failed = true;
        emit({'event': 'error', 'message': 'Dart run failed: $error'});
      });
    } else if (active != null && !active.queue.isClosed) {
      active.queue.add(msg);
    } else {
      emit({'event': 'error', 'message': 'Unknown command: $cmd'});
    }
  }
  _program?.dispose();
  try { await _sharedClient?.close(); } catch (_) {}
  exit(0);
}

Future<Map<String, dynamic>?> handleStart(Map<String, dynamic> msg, DebugRun run) async {
  final queue = run.queue;
  final code = msg['code'] as String? ?? '';
  final testCase = msg['testCase'] as String? ?? '';
  final meta = (msg['metaData'] as Map?)?.cast<String, dynamic>() ?? {};
  final bps = ((msg['breakpoints'] as List?) ?? []).map((e) => (e as num).toInt()).toSet();

  _runSeq++;
  final inputs = <String>[];
  final source = buildHarness(code, meta, testCase, inputs);
  if (_program?.source != source) {
    _program?.dispose();
    _program = null;
    _program = await DartProgram.compile(source);
  }
  if (run.cancelled) return null;
  if (msg['prepareOnly'] == true) return {'event': 'prepared'};
  final program = _program!;
  final srcFile = program.file;

  final outBuf = StringBuffer();
  var outCursor = 0;
  String drainStdout() {
    final s = outBuf.toString();
    if (outCursor >= s.length) return '';
    final d = s.substring(outCursor);
    outCursor = s.length;
    return d.length > 65536 ? d.substring(0, 65536) : d;
  }

  final errors = <String>[];
  Map? result;
  run.events.listen((event) {
    if (event == null) {
      if (!run.exited.isCompleted) run.exited.complete();
      queue.close();
    } else if (event is List) {
      errors.add(event.first.toString());
      queue.close();
    } else if (event is Map) {
      result = event;
      queue.close();
    } else {
      outBuf.writeln(event);
    }
  });

  Isolate iso;
  try {
    iso = await program.spawn(inputs, run.events.sendPort);
    run.worker = iso;
  } catch (_) {
    program.dispose();
    _program = null;
    rethrow;
  }

  if (run.cancelled) return null;
  final client = await getVmServiceClient();
  final isolateId = dev.Service.getIsolateId(iso);
  if (isolateId == null) throw StateError('Could not locate spawned Dart isolate');

  final scriptUri = srcFile.uri.toString();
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

  run.subscription = client.events.listen((ev) {
    final event = (ev['event'] as Map?)?.cast<String, dynamic>();
    if (event == null) return;
    final evIsoId = (event['isolate'] as Map?)?['id'] as String?;
    if (evIsoId != isolateId) return;
    final kind = event['kind'] as String?;
    if (kind == 'PauseBreakpoint' || kind == 'PauseInterrupted' || kind == 'PauseException') {
      if (!queue.isClosed) queue.add(event);
    }
  }, onDone: () {
    if (!queue.isClosed) queue.addError(StateError('VM service disconnected'));
  });

  // Pause on exceptions to capture a crash snapshot inside user code before runZoned unwinds.
  try {
    await client.call('setIsolatePauseMode', {
      'isolateId': isolateId,
      'exceptionPauseMode': 'All',
    });
  } catch (_) {}

  // Resume the paused isolate to begin execution.
  if (run.cancelled) return null;
  if (client.isClosed) throw StateError('VM service disconnected');
  iso.resume(iso.pauseCapability!);

  var paused = false;
  Map<String, dynamic>? crashSnap;
  await for (final ev in queue.stream) {
    if (run.cancelled) return null;
    final command = ev['cmd'];
    if (command != null) {
      if (!paused) continue;
      if (ev['breakpoints'] is List) {
        await syncBreakpoints((ev['breakpoints'] as List).cast<int>().toSet());
      }
      if (run.cancelled) return null;
      const steps = {'stepOver': 'Over', 'stepInto': 'Into', 'stepOut': 'Out'};
      if (command == 'continue' || steps.containsKey(command)) {
        paused = false;
        await client.call('resume', {
          'isolateId': isolateId,
          if (steps.containsKey(command)) 'step': steps[command],
        });
      } else if (command == 'expand') {
        final value = refs[ev['ref']];
        final reply = <String, dynamic>{'event': 'expandResult', 'ref': ev['ref'], 'reqId': ev['reqId']};
        if (value == null) {
          reply['error'] = 'Invalid ref';
        } else {
          final start = (ev['start'] as int? ?? 0).clamp(0, 0x7fffffff).toInt();
          final count = (ev['count'] as int? ?? 32).clamp(1, 128).toInt();
          reply['value'] = await previewValue(client, isolateId, value, 0, start, count);
        }
        emit(reply);
      } else if (command == 'eval') {
        try {
          final res = await client.call('evaluateInFrame', {
            'isolateId': isolateId,
            'frameIndex': 0,
            'expression': ev['expr'] as String? ?? '',
          });
          emit({'event': 'evalResult', 'value': await summarizeVmValue(client, isolateId, res)});
        } catch (error) {
          emit({'event': 'evalResult', 'error': error.toString()});
        }
      }
      continue;
    }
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
      if (kind != 'PauseException') locals.addAll(await frameLocals(client, isolateId, topFrame));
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
        final crashLocals = await frameLocals(client, isolateId, userFrame);
        crashSnap = {
          'line': ln,
          'function': fn,
          'locals': crashLocals,
        };
      }
      if (run.cancelled) return null;
      await client.call('resume', {'isolateId': isolateId});
      continue;
    }

    paused = true;
    emit({
      'event': 'stopped',
      'line': lineNo,
      'function': funcName,
      'locals': locals,
      'stdout': drainStdout(),
    });
  }

  if (run.cancelled) return null;
  try {
    await run.exited.future.timeout(const Duration(seconds: 5));
  } on TimeoutException {
    if (result == null) rethrow;
  }

  final err = errors.join('\n').trim();
  final exitEv = <String, dynamic>{
    'event': 'exited',
    'returnValue': result?['result'],
    'stdout': drainStdout(),
    'error': err.isNotEmpty ? err : null,
  };
  if (err.isNotEmpty && crashSnap != null) {
    exitEv['line'] = crashSnap['line'];
    final fn = crashSnap['function'] as String?;
    if (fn != null && fn.isNotEmpty) exitEv['function'] = fn;
    exitEv['locals'] = crashSnap['locals'];
  }
  return exitEv;
}
