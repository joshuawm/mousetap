#!/usr/bin/env php
<?php
// SPDX-License-Identifier: Apache-2.0
// Resident PHP 8.5 debug daemon for LeetCode problems (stdlib only, token_get_all AST instrumentation).
// Protocol: line-delimited JSON over stdin/stdout.
// Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
// Events:   ready, stopped, evalResult, exited, error.

class ListNode {
    public int $val;
    public ?ListNode $next;
    public function __construct(int $val = 0, ?ListNode $next = null) {
        $this->val = $val;
        $this->next = $next;
    }
}

class TreeNode {
    public int $val;
    public ?TreeNode $left;
    public ?TreeNode $right;
    public function __construct(int $val = 0, ?TreeNode $left = null, ?TreeNode $right = null) {
        $this->val = $val;
        $this->left = $left;
        $this->right = $right;
    }
}

class __LcAbortRun extends \Exception {}
class __LcTimeLimit extends \Exception {}

class __LcDbg {
    public static $protoOut;
    public static $protoIn;
    public static array $breakpoints = [];
    public static string $mode = 'run';
    public static int $depth = 0;
    public static int $targetDepth = -1;
    public static int $steps = 0;
    public static float $startTime = 0.0;
    public static float $timeLimitSec = 15.0;
    public static bool $daemonQuitting = false;
    public static string $stdoutBuf = '';
    public static int $stdoutCursor = 0;
    public static int $lastLine = 0;
    public static string $lastFunc = '';
    public static ?\Throwable $crashExc = null;
    public static int $crashLine = 0;
    public static string $crashFunc = '';
    public static ?array $crashLocals = null;

    public static function emit(array $obj): void {
        fwrite(self::$protoOut, json_encode($obj, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
        fflush(self::$protoOut);
    }

    public static function reset(array $bps): void {
        self::$breakpoints = array_fill_keys(array_map('intval', $bps), true);
        self::$mode = 'run';
        self::$depth = 0;
        self::$targetDepth = -1;
        self::$steps = 0;
        self::$startTime = microtime(true);
        self::$stdoutBuf = '';
        self::$stdoutCursor = 0;
        self::$lastLine = 0;
        self::$lastFunc = '';
        self::$crashExc = null;
        self::$crashLine = 0;
        self::$crashFunc = '';
        self::$crashLocals = null;
    }

    private static function captureLocals(array &$vars, ?object $receiver): array {
        if ($receiver !== null) {
            foreach ((array)$receiver as $name => $value) {
                $parts = explode("\0", (string)$name);
                $vars['this->' . end($parts)] = $value;
            }
        }
        $locals = [];
        foreach ($vars as $k => $v) {
            if ($k === 'this' || str_starts_with($k, '__lc')) continue;
            $locals['$' . $k] = self::summarize($v, 0);
        }
        return $locals;
    }

    public static function recordCrash(\Throwable $e, array $vars, ?object $receiver = null): void {
        if ($e instanceof __LcAbortRun || $e instanceof __LcTimeLimit) return;
        if (self::$crashExc === $e) return;
        self::$crashExc = $e;
        self::$crashLine = self::$lastLine;
        self::$crashFunc = self::$lastFunc;
        self::$refs = [];
        self::$crashLocals = self::captureLocals($vars, $receiver);
    }

    public static function enter(): void { self::$depth++; }
    public static function exitFn(): void { if (self::$depth > 0) self::$depth--; }

    public static function drainStdout(): string {
        if (ob_get_level() > 0) {
            $chunk = ob_get_contents();
            if ($chunk !== false && $chunk !== '') {
                self::$stdoutBuf .= $chunk;
                ob_clean();
            }
        }
        $len = strlen(self::$stdoutBuf);
        if (self::$stdoutCursor >= $len) return '';
        $delta = substr(self::$stdoutBuf, self::$stdoutCursor);
        self::$stdoutCursor = $len;
        return strlen($delta) > 65536 ? substr($delta, 0, 65536) : $delta;
    }

    public static function serializeList(?ListNode $head): array {
        $out = [];
        $seen = [];
        $cur = $head;
        while ($cur !== null) {
            if (count($out) >= 100000) throw new \LengthException('ListNode result exceeds node limit');
            $id = spl_object_id($cur);
            if (isset($seen[$id])) { $out[] = '<cycle>'; break; }
            $seen[$id] = true;
            $out[] = $cur->val;
            $cur = $cur->next;
        }
        return $out;
    }

    public static function serializeTree(?TreeNode $root, ?int $max = null): array {
        if ($root === null) return [];
        $out = [];
        $q = [$root];
        $seen = [];
        $count = 0;
        for ($i = 0; $i < count($q) && ($max === null || $count < $max); $i++) {
            $cur = $q[$i];
            if ($cur === null) { $out[] = null; continue; }
            $id = spl_object_id($cur);
            if (isset($seen[$id])) { $out[] = '<cycle>'; continue; }
            if ($count >= 100000) throw new \LengthException('TreeNode result exceeds node limit');
            $seen[$id] = true;
            $out[] = $cur->val;
            $count++;
            $q[] = $cur->left;
            $q[] = $cur->right;
        }
        while (!empty($out) && end($out) === null) array_pop($out);
        return $out;
    }

    public static array $refs = [];
    private static int $nextRef = 0;

    public static function summarize($val, int $depth = 0): array {
        $preview = self::preview($val, $depth);
        $children = $preview['items'] ?? $preview['entries'] ?? $preview['fields'] ?? null;
        if ($children !== null && count($children) < $preview['len']) {
            $preview['ref'] = ++self::$nextRef;
            self::$refs[self::$nextRef] = [$val, $preview['k'], $preview['len']];
        }
        return $preview;
    }

    private static function expand(array $msg): array {
        $ref = $msg['ref'] ?? 0;
        $reply = ['event' => 'expandResult', 'reqId' => $msg['reqId'], 'ref' => $ref];
        if (!isset(self::$refs[$ref])) return $reply + ['error' => 'Invalid ref'];
        [$val, $kind, $len] = self::$refs[$ref];
        $start = max(0, (int)($msg['start'] ?? 0));
        $count = min(128, max(1, (int)($msg['count'] ?? 32)));
        $page = [];
        if ($kind === 'struct') {
            $fields = array_slice(get_object_vars($val), $start, $count, true);
            foreach ($fields as $key => $item) $page[] = [(string)$key, self::summarize($item, 1)];
            return $reply + ['value' => ['k' => 'struct', 't' => get_class($val), 'len' => $len, 'fields' => $page]];
        }
        // SPL iterators can remove elements even when only reading a page.
        if ($val instanceof \Traversable) $val = clone $val;
        $index = 0;
        foreach ($val as $key => $item) {
            if ($index++ < $start) continue;
            $page[] = $kind === 'map' ? [self::summarize($key, 1), self::summarize($item, 1)] : self::summarize($item, 1);
            if (count($page) >= $count) break;
        }
        $field = $kind === 'map' ? 'entries' : 'items';
        return $reply + ['value' => ['k' => $kind, 'len' => $len, $field => $page]];
    }

    private static function preview($val, int $depth): array {
        if ($val === null) return ['k' => 'null'];
        if (is_bool($val)) return ['k' => 'bool', 'v' => $val];
        if (is_int($val)) return ['k' => 'int', 'v' => (string)$val];
        if (is_float($val)) {
            if (is_nan($val)) return ['k' => 'float', 'v' => 'NaN'];
            if (is_infinite($val)) return ['k' => 'float', 'v' => $val > 0 ? 'Inf' : '-Inf'];
            return ['k' => 'float', 'v' => $val];
        }
        if (is_string($val)) {
            if (strlen($val) > 256) return ['k' => 'str', 'v' => substr($val, 0, 256), 'len' => strlen($val), 'trunc' => true];
            return ['k' => 'str', 'v' => $val];
        }
        if ($val instanceof ListNode) {
            $nodes = [];
            $seen = [];
            $cur = $val;
            $cycleTo = null;
            while ($cur !== null && count($nodes) < 64) {
                $id = spl_object_id($cur);
                if (isset($seen[$id])) { $cycleTo = $seen[$id]; break; }
                $seen[$id] = count($nodes);
                $nodes[] = ['k' => 'int', 'v' => (string)$cur->val];
                $cur = $cur->next;
            }
            $res = ['k' => 'list', 'val' => ['k' => 'int', 'v' => (string)$val->val], 'nodes' => $nodes];
            if ($cur !== null) $cycleTo = $seen[spl_object_id($cur)] ?? null;
            if ($cycleTo !== null) $res['cycleTo'] = $cycleTo;
            elseif ($cur !== null) $res['trunc'] = true;
            return $res;
        }
        if ($val instanceof TreeNode) {
            $raw = self::serializeTree($val, 64);
            $nodes = [];
            foreach ($raw as $x) {
                $nodes[] = $x === null ? null : ($x === '<cycle>' ? ['k' => 'raw', 'text' => '<cycle>'] : ['k' => 'int', 'v' => (string)$x]);
            }
            return ['k' => 'tree', 'val' => ['k' => 'int', 'v' => (string)$val->val], 'nodes' => $nodes];
        }
        if (is_array($val)) {
            $isList = array_is_list($val);
            $len = count($val);
            if ($isList) {
                $items = [];
                if ($depth < 3) {
                    $n = 0;
                    foreach ($val as $v) { if ($n++ >= 32) break; $items[] = self::summarize($v, $depth + 1); }
                }
                return ['k' => 'seq', 't' => 'array', 'len' => $len, 'items' => $items];
            } else {
                $entries = [];
                if ($depth < 3) {
                    $n = 0;
                    foreach ($val as $k => $v) {
                        if ($n++ >= 32) break;
                        $entries[] = [self::summarize($k, $depth + 1), self::summarize($v, $depth + 1)];
                    }
                }
                return ['k' => 'map', 't' => 'array', 'len' => $len, 'entries' => $entries];
            }
        }
        if (is_object($val)) {
            $cls = get_class($val);
            if ($val instanceof \Traversable) {
                if (!in_array($cls, [\SplStack::class, \SplQueue::class, \SplDoublyLinkedList::class,
                    \SplMinHeap::class, \SplMaxHeap::class, \SplPriorityQueue::class,
                    \SplFixedArray::class, \ArrayObject::class, \ArrayIterator::class], true)) {
                    return ['k' => 'raw', 't' => $cls, 'text' => '<' . $cls . '>'];
                }
                $items = [];
                $total = count($val);
                if ($depth < 3) {
                    $copy = clone $val;
                    foreach ($copy as $v) {
                        $items[] = self::summarize($v, $depth + 1);
                        if (count($items) >= 32) break;
                    }
                }
                $res = ['k' => 'seq', 't' => $cls, 'len' => $total, 'items' => $items];
                if ($val instanceof \SplStack) $res['sub'] = 'stack';
                elseif ($val instanceof \SplQueue) $res['sub'] = 'queue';
                elseif ($val instanceof \SplHeap || $val instanceof \SplPriorityQueue) $res['sub'] = 'heap';
                return $res;
            }
            $fields = [];
            $properties = get_object_vars($val);
            if ($depth < 3) {
                $n = 0;
                foreach ($properties as $k => $v) {
                    if ($n++ >= 32) break;
                    $fields[] = [(string)$k, self::summarize($v, $depth + 1)];
                }
            }
            if ($properties) return ['k' => 'struct', 't' => $cls, 'fields' => $fields, 'len' => count($properties)];
            return ['k' => 'raw', 't' => $cls, 'text' => '<' . $cls . '>'];
        }
        return ['k' => 'raw', 'text' => (string)$val];
    }

    public static function step(int $line, string $func, array $vars, ?object $receiver = null): void {
        self::$lastLine = $line;
        self::$lastFunc = $func;
        self::$steps++;
        if ((self::$steps & 0x3FF) === 0 && self::$timeLimitSec > 0) {
            if ((microtime(true) - self::$startTime) > self::$timeLimitSec) {
                throw new __LcTimeLimit();
            }
        }

        $shouldPause = isset(self::$breakpoints[$line])
            || self::$mode === 'stepInto'
            || (self::$mode === 'stepOver' && self::$depth <= self::$targetDepth)
            || (self::$mode === 'stepOut' && self::$depth < self::$targetDepth);
        if (!$shouldPause) return;
        self::$refs = [];

        $locals = self::captureLocals($vars, $receiver);

        self::emit([
            'event' => 'stopped',
            'line' => $line,
            'function' => $func,
            'locals' => (object)$locals,
            'stdout' => self::drainStdout(),
        ]);

        while (true) {
            $raw = fgets(self::$protoIn);
            if ($raw === false) {
                self::$daemonQuitting = true;
                throw new __LcAbortRun();
            }
            $raw = trim($raw);
            if ($raw === '') continue;
            $cmsg = json_decode($raw, true);
            if (!is_array($cmsg)) {
                self::emit(['event' => 'error', 'message' => 'Invalid JSON']);
                continue;
            }
            if (isset($cmsg['breakpoints']) && is_array($cmsg['breakpoints'])) {
                self::$breakpoints = array_fill_keys(array_map('intval', $cmsg['breakpoints']), true);
            }
            $cmd = $cmsg['cmd'] ?? '';
            if ($cmd === 'continue') {
                self::$mode = 'run'; self::$targetDepth = -1; return;
            } elseif ($cmd === 'stepInto') {
                self::$mode = 'stepInto'; self::$targetDepth = self::$depth; return;
            } elseif ($cmd === 'stepOver') {
                self::$mode = 'stepOver'; self::$targetDepth = self::$depth; return;
            } elseif ($cmd === 'stepOut') {
                self::$mode = 'stepOut'; self::$targetDepth = self::$depth; return;
            } elseif ($cmd === 'expand') {
                self::emit(self::expand($cmsg));
            } elseif ($cmd === 'eval') {
                $expr = trim((string)($cmsg['expr'] ?? ''));
                $key = ltrim($expr, '$');
                if (array_key_exists($key, $vars)) {
                    self::emit(['event' => 'evalResult', 'value' => self::summarize($vars[$key], 0)]);
                } else {
                    self::emit(['event' => 'evalResult', 'error' => "Variable not in scope: $expr"]);
                }
            } elseif ($cmd === 'stop' || $cmd === 'quit') {
                throw new __LcAbortRun();
            } else {
                self::emit(['event' => 'error', 'message' => "Unknown command while paused: $cmd"]);
            }
        }
    }
}

function __lc_instrument(string $userCode, string $classSuffix): string {
    // Strip leading <?php if present so we can wrap cleanly.
    $code = preg_replace('/^\s*<\?(php)?\s*/i', '', $userCode);
    $tokens = token_get_all("<?php\n" . $code);
    $out = '';
    $n = count($tokens);
    $braceDepth = 0;
    $inFunc = false;
    $funcName = '<top>';
    $funcBraceDepth = -1;
    $pendingFunc = false;
    $expectStmt = false;

    for ($i = 1; $i < $n; $i++) {
        $tok = $tokens[$i];
        $isArr = is_array($tok);
        $id = $isArr ? $tok[0] : null;
        $text = $isArr ? $tok[1] : $tok;
        $line = $isArr ? ($tok[2] - 1) : 0;

        // Rename `class Solution` -> `class Solution_<suffix>` so multiple runs coexist in one PHP process.
        if ($id === T_CLASS) {
            $out .= $text;
            for ($j = $i + 1; $j < $n; $j++) {
                $t2 = $tokens[$j];
                if (is_array($t2) && $t2[0] === T_STRING && strcasecmp($t2[1], 'Solution') === 0) {
                    $tokens[$j][1] = 'Solution_' . $classSuffix;
                    break;
                }
                if (!is_array($t2) || ($t2[0] !== T_WHITESPACE && $t2[0] !== T_COMMENT)) break;
            }
            continue;
        }

        if ($id === T_FUNCTION) {
            $pendingFunc = true;
            for ($j = $i + 1; $j < $n; $j++) {
                $t2 = $tokens[$j];
                if (is_array($t2) && $t2[0] === T_STRING) { $funcName = $t2[1]; break; }
                if (!is_array($t2) && $t2 === '(') break;
            }
            $out .= $text;
            continue;
        }

        if ($text === '{') {
            $braceDepth++;
            $out .= $text;
            if ($pendingFunc) {
                $pendingFunc = false;
                $inFunc = true;
                $funcBraceDepth = $braceDepth;
                $out .= ' __LcDbg::enter(); try { ';
                $expectStmt = true;
            } elseif ($inFunc) {
                $expectStmt = true;
            }
            continue;
        }

        if ($text === '}') {
            if ($inFunc && $braceDepth === $funcBraceDepth) {
                $out .= ' } catch (\Throwable $__lc_e) { __LcDbg::recordCrash($__lc_e, get_defined_vars()); throw $__lc_e; } finally { __LcDbg::exitFn(); } }';
                $inFunc = false;
                $funcBraceDepth = -1;
                $expectStmt = false;
            } else {
                $out .= $text;
                if ($inFunc) $expectStmt = true;
            }
            $braceDepth--;
            continue;
        }

        if ($inFunc && $expectStmt) {
            if ($id === T_WHITESPACE || $id === T_COMMENT || $id === T_DOC_COMMENT) {
                $out .= $text;
                continue;
            }
            if ($id !== T_ELSE && $id !== T_ELSEIF && $id !== T_CATCH && $id !== T_FINALLY && $id !== T_CASE && $id !== T_DEFAULT) {
                $fnLit = addslashes($funcName);
                $out .= "__LcDbg::step($line, '$fnLit', get_defined_vars()); ";
            }
            $expectStmt = false;
        }

        $out .= $text;
        if ($inFunc && $text === ';') {
            // Look ahead: don't inject inside for(;;) header (heuristic: track parens? Simpler: only inject when parenDepth == 0)
            $expectStmt = true;
        }
    }
    return $out;
}

// Refined instrumentor that tracks parenthesis depth so `for ($i = 0; $i < $n; $i++)` is never broken!
function __lc_instrument_safe(string $userCode, string $namespace): string {
    $code = preg_replace('/^(\s*)<\?(?:php)?/i', '$1', $userCode);
    $prefix = '';
    if (preg_match('/^\s*declare\s*\(\s*strict_types\s*=\s*[01]\s*\)\s*;/i', $code, $match)) {
        $prefix = $match[0];
        $code = str_repeat("\n", substr_count($prefix, "\n")) . substr($code, strlen($prefix));
    }
    $tokens = token_get_all("<?php\n" . $code);
    static $globals = null;
    $globals ??= array_change_key_case(array_flip(array_merge(get_declared_classes(), get_declared_interfaces())));
    $imports = [];
    $defined = [];
    $importing = false;
    $declaring = false;
    $out = '';
    $n = count($tokens);
    $braceDepth = 0;
    $parenDepth = 0;
    $inFunc = false;
    $funcName = '<top>';
    $funcBraceDepth = -1;
    $pendingFunc = false;
    $expectStmt = false;

    for ($i = 1; $i < $n; $i++) {
        $tok = $tokens[$i];
        $isArr = is_array($tok);
        $id = $isArr ? $tok[0] : null;
        $text = $isArr ? $tok[1] : $tok;
        $line = $isArr ? ($tok[2] - 1) : 0;

        if ($text === '(') $parenDepth++;
        elseif ($text === ')') $parenDepth--;

        if ($id === T_USE && $braceDepth === 0) $importing = true;
        if ($text === ';') $importing = false;
        if ($id === T_STRING) {
            $name = strtolower($text);
            if ($importing || $declaring) $defined[$name] = true;
            elseif (isset($globals[$name])) $imports[$name] = $text;
        } elseif ($importing && ($id === T_NAME_QUALIFIED || $id === T_NAME_FULLY_QUALIFIED)) {
            $defined[strtolower(substr(strrchr($text, '\\'), 1))] = true;
        }
        if (!in_array($id, [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) {
            $declaring = in_array($id, [T_CLASS, T_INTERFACE, T_TRAIT, T_ENUM], true);
        }

        if ($id === T_FUNCTION && $parenDepth === 0) {
            $pendingFunc = true;
            for ($j = $i + 1; $j < $n; $j++) {
                $t2 = $tokens[$j];
                if (is_array($t2) && $t2[0] === T_STRING) { $funcName = $t2[1]; break; }
                if (!is_array($t2) && $t2 === '(') break;
            }
            $out .= $text;
            continue;
        }

        if ($text === '{') {
            $braceDepth++;
            $out .= $text;
            if ($pendingFunc) {
                $pendingFunc = false;
                $inFunc = true;
                $funcBraceDepth = $braceDepth;
                $out .= ' \__LcDbg::enter(); try { ';
                $expectStmt = true;
            } elseif ($inFunc && $parenDepth === 0) {
                $expectStmt = true;
            }
            continue;
        }

        if ($text === '}') {
            if ($inFunc && $braceDepth === $funcBraceDepth) {
                $out .= ' } catch (\Throwable $__lc_e) { \__LcDbg::recordCrash($__lc_e, \get_defined_vars(), $this ?? null); throw $__lc_e; } finally { \__LcDbg::exitFn(); } }';
                $inFunc = false;
                $funcBraceDepth = -1;
                $expectStmt = false;
            } else {
                $out .= $text;
                if ($inFunc && $parenDepth === 0) $expectStmt = true;
            }
            $braceDepth--;
            continue;
        }

        if ($inFunc && $expectStmt && $parenDepth === 0) {
            if ($id === T_WHITESPACE || $id === T_COMMENT || $id === T_DOC_COMMENT) {
                $out .= $text;
                continue;
            }
            if ($id !== T_ELSE && $id !== T_ELSEIF && $id !== T_CATCH && $id !== T_FINALLY && $id !== T_CASE && $id !== T_DEFAULT) {
                $fnLit = addslashes($funcName);
                $out .= "\\__LcDbg::step($line, '$fnLit', \\get_defined_vars(), \$this ?? null); ";
            }
            $expectStmt = false;
        }

        $out .= $text;
        if ($inFunc && $parenDepth === 0 && $text === ';') {
            $expectStmt = true;
        }
    }
    $imports = array_diff_key($imports, $defined);
    $use = $imports ? 'use ' . implode(', ', $imports) . '; ' : '';
    return $prefix . "namespace $namespace; " . $use . $out;
}

function __lc_deserialize_list($arr): ?ListNode {
    if (!is_array($arr) || empty($arr)) return null;
    $dummy = new ListNode(0);
    $cur = $dummy;
    foreach ($arr as $v) {
        $cur->next = new ListNode((int)$v);
        $cur = $cur->next;
    }
    return $dummy->next;
}

function __lc_deserialize_tree($arr): ?TreeNode {
    if (!is_array($arr) || empty($arr) || $arr[0] === null) return null;
    $root = new TreeNode((int)$arr[0]);
    $q = [$root];
    $i = 1;
    $n = count($arr);
    while (!empty($q) && $i < $n) {
        $cur = array_shift($q);
        if ($i < $n && $arr[$i] !== null) {
            $cur->left = new TreeNode((int)$arr[$i]);
            $q[] = $cur->left;
        }
        $i++;
        if ($i < $n && $arr[$i] !== null) {
            $cur->right = new TreeNode((int)$arr[$i]);
            $q[] = $cur->right;
        }
        $i++;
    }
    return $root;
}

function __lc_deserialize_param(string $type, string $raw) {
    $val = json_decode($raw, true);
    if ($type === 'ListNode') return __lc_deserialize_list($val);
    if ($type === 'TreeNode') return __lc_deserialize_tree($val);
    return $val;
}

__LcDbg::$protoIn = STDIN;
__LcDbg::$protoOut = STDOUT;
__LcDbg::$timeLimitSec = (float)(getenv('LC_TIME_LIMIT') ?: 15);
__LcDbg::emit(['event' => 'ready']);

$runSeq = 0;
while (!__LcDbg::$daemonQuitting && ($line = fgets(__LcDbg::$protoIn)) !== false) {
    $line = trim($line);
    if ($line === '') continue;
    $msg = json_decode($line, true);
    if (!is_array($msg)) {
        __LcDbg::emit(['event' => 'error', 'message' => 'Invalid JSON']);
        continue;
    }
    $cmd = $msg['cmd'] ?? '';
    if ($cmd === 'quit') break;
    if ($cmd !== 'start') {
        __LcDbg::emit(['event' => 'error', 'message' => "Unknown command: $cmd"]);
        continue;
    }

    $runSeq++;
    $namespace = "__LcRun_$runSeq";
    $code = (string)($msg['code'] ?? '');
    $testCase = (string)($msg['testCase'] ?? '');
    $meta = is_array($msg['metaData'] ?? null) ? $msg['metaData'] : [];
    $bps = is_array($msg['breakpoints'] ?? null) ? $msg['breakpoints'] : [];

    $design = $meta['design'] ?? null;
    $className = $design['className'] ?? 'Solution';
    $instrumented = __lc_instrument_safe($code, $namespace);
    try {
        eval($instrumented);
    } catch (\Throwable $e) {
        __LcDbg::emit(['event' => 'exited', 'returnValue' => null, 'stdout' => '', 'error' => $e->getMessage()]);
        continue;
    }

    $clsName = $namespace . '\\' . $className;
    $fnName = (string)($meta['name'] ?? '');
    if (!class_exists($clsName)) {
        __LcDbg::emit(['event' => 'exited', 'returnValue' => null, 'stdout' => '', 'error' => "Class '$className' not found"]);
        continue;
    }
    if (!$design && !method_exists($clsName, $fnName)) {
        __LcDbg::emit(['event' => 'exited', 'returnValue' => null, 'stdout' => '', 'error' => "Method '$fnName' not found on Solution"]);
        continue;
    }

    $paramDefs = is_array($meta['params'] ?? null) ? $meta['params'] : [];
    $rawLines = array_values(array_filter(explode("\n", $testCase), fn($l) => trim($l) !== ''));
    $args = [];
    foreach ($paramDefs as $idx => $p) {
        $args[] = __lc_deserialize_param((string)($p['type'] ?? ''), $rawLines[$idx] ?? 'null');
    }

    __LcDbg::reset($bps);
    ob_start();
    $retVal = null;
    $errStr = null;
    $crashExc = null;
    $aborted = false;

    try {
        $sol = $design ? null : new $clsName();
        $results = [];
        foreach ($design['calls'] ?? [['method' => $fnName, 'returns' => $meta['return']['type'] ?? 'void']] as $call) {
            if ($design) {
                $args = array_map(fn($arg) => __lc_deserialize_param($arg['type'], $arg['raw']), $call['args']);
            }
            if ($call['ctor'] ?? false) {
                $sol = new $clsName(...$args);
                $results[] = null;
                continue;
            }
            $value = $sol->{$call['method']}(...$args);
            if ($call['returns'] === 'void') $value = null;
            if ($value instanceof ListNode) $value = __LcDbg::serializeList($value);
            if ($value instanceof TreeNode) $value = __LcDbg::serializeTree($value);
            $results[] = $value;
        }
        $retVal = $design ? $results : $results[0];
    } catch (__LcAbortRun $e) {
        $aborted = true;
    } catch (__LcTimeLimit $e) {
        $errStr = 'Time limit exceeded';
    } catch (\Throwable $e) {
        $crashExc = $e;
        $errStr = get_class($e) . ': ' . $e->getMessage();
    } finally {
        $tailOut = __LcDbg::drainStdout();
        if (ob_get_level() > 0) ob_end_clean();
    }

    __LcDbg::$refs = [];
    unset($sol, $results, $value);
    if ($aborted) {
        __LcDbg::emit(['event' => 'cancelled']);
        continue;
    }
    $ev = [
        'event' => 'exited',
        'returnValue' => $retVal,
        'stdout' => $tailOut,
        'error' => $errStr,
    ];
    if ($errStr !== null && $crashExc !== null && __LcDbg::$crashExc === $crashExc) {
        if (__LcDbg::$crashLine >= 1) $ev['line'] = __LcDbg::$crashLine;
        if (__LcDbg::$crashFunc !== '') $ev['function'] = __LcDbg::$crashFunc;
        if (__LcDbg::$crashLocals !== null) $ev['locals'] = (object)__LcDbg::$crashLocals;
    }
    __LcDbg::emit($ev);
}
