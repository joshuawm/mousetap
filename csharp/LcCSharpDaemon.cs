// SPDX-License-Identifier: Apache-2.0
// Resident C# debug daemon for LeetCode problems (in-process Roslyn + AST instrumentation).
// Protocol: line-delimited JSON over stdin/stdout.
// Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
// Events:   ready, stopped, evalResult, exited, error.

using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

public class ListNode
{
    public int val;
    public ListNode? next;
    public ListNode(int val = 0, ListNode? next = null)
    {
        this.val = val;
        this.next = next;
    }
}

public class TreeNode
{
    public int val;
    public TreeNode? left;
    public TreeNode? right;
    public TreeNode(int val = 0, TreeNode? left = null, TreeNode? right = null)
    {
        this.val = val;
        this.left = left;
        this.right = right;
    }
}

public static class __LcDbg
{
    internal static TextReader In = Console.In;
    internal static TextWriter ProtoOut = Console.Out;
    internal static StringWriter? UserOut;
    internal static int UserOutCursor;

    internal static HashSet<int> Breakpoints = new();
    internal static string Mode = "run"; // run | stepInto | stepOver | stepOut
    internal static int TargetDepth = -1;
    internal static int Depth = 0;
    internal static long StartTicks;
    internal static long TimeLimitMs = 15000;
    internal static int StepCount;
    internal static bool DaemonQuitting;

    internal sealed class AbortRunException : Exception { }
    internal sealed class TimeLimitException : Exception { }

    internal static void Reset(HashSet<int> bps)
    {
        Breakpoints = bps;
        Mode = "run";
        TargetDepth = -1;
        Depth = 0;
        StepCount = 0;
        StartTicks = Environment.TickCount64;
        UserOutCursor = 0;
        LastLine = -1;
        LastFunc = "";
        LastGetLocals = null;
    }

    public static int LastLine = -1;
    public static string LastFunc = "";
    public static Func<Dictionary<string, object?>>? LastGetLocals = null;

    public static JsonObject? CaptureCrashLocals()
    {
        if (LastGetLocals == null) return null;
        LcJson.ClearRefs();
        Dictionary<string, object?> locals;
        try { locals = LastGetLocals(); }
        catch { return null; }
        var summarized = new JsonObject();
        foreach (var kv in locals)
            summarized[kv.Key] = LcJson.Summarize(kv.Value, 0);
        return summarized;
    }

    public static void Enter() => Depth++;
    public static void Exit() { if (Depth > 0) Depth--; }

    public static void Step(int line, string func, Func<Dictionary<string, object?>> getLocals)
    {
        LastLine = line;
        LastFunc = func;
        LastGetLocals = getLocals;
        StepCount++;
        if ((StepCount & 0x3FF) == 0 && TimeLimitMs > 0)
        {
            if (Environment.TickCount64 - StartTicks > TimeLimitMs)
                throw new TimeLimitException();
        }

        bool shouldPause = Breakpoints.Contains(line)
            || Mode == "stepInto"
            || (Mode == "stepOver" && Depth <= TargetDepth)
            || (Mode == "stepOut" && Depth < TargetDepth);

        if (!shouldPause) return;
        LcJson.ClearRefs();

        Dictionary<string, object?> locals;
        try { locals = getLocals(); }
        catch { locals = new Dictionary<string, object?>(); }

        var summarized = new JsonObject();
        foreach (var kv in locals)
            summarized[kv.Key] = LcJson.Summarize(kv.Value, 0);

        LcJson.Emit(ProtoOut, new JsonObject
        {
            ["event"] = "stopped",
            ["line"] = line,
            ["function"] = func,
            ["locals"] = summarized,
            ["stdout"] = DrainStdout(),
        });

        while (true)
        {
            string? raw = In.ReadLine();
            if (raw == null)
            {
                DaemonQuitting = true;
                throw new AbortRunException();
            }
            raw = raw.Trim();
            if (raw.Length == 0) continue;

            JsonObject? msg;
            try { msg = JsonNode.Parse(raw) as JsonObject; }
            catch (Exception ex)
            {
                LcJson.Emit(ProtoOut, new JsonObject { ["event"] = "error", ["message"] = $"Invalid JSON: {ex.Message}" });
                continue;
            }
            if (msg == null)
            {
                LcJson.Emit(ProtoOut, new JsonObject { ["event"] = "error", ["message"] = "Expected JSON object" });
                continue;
            }

            string cmd = msg["cmd"]?.GetValue<string>() ?? "";
            if (msg["breakpoints"] is JsonArray bpArr)
            {
                Breakpoints = new HashSet<int>();
                foreach (var n in bpArr)
                    if (n != null && n.GetValue<int>() is int b) Breakpoints.Add(b);
            }

            switch (cmd)
            {
                case "continue":
                    Mode = "run";
                    TargetDepth = -1;
                    return;
                case "stepInto":
                    Mode = "stepInto";
                    TargetDepth = Depth;
                    return;
                case "stepOver":
                    Mode = "stepOver";
                    TargetDepth = Depth;
                    return;
                case "stepOut":
                    Mode = "stepOut";
                    TargetDepth = Depth;
                    return;
                case "expand":
                    LcJson.Emit(ProtoOut, LcJson.Expand(msg));
                    break;
                case "eval":
                    string expr = (msg["expr"]?.GetValue<string>() ?? "").Trim();
                    if (locals.TryGetValue(expr, out var val))
                    {
                        LcJson.Emit(ProtoOut, new JsonObject
                        {
                            ["event"] = "evalResult",
                            ["value"] = LcJson.Summarize(val, 0),
                        });
                    }
                    else
                    {
                        LcJson.Emit(ProtoOut, new JsonObject
                        {
                            ["event"] = "evalResult",
                            ["error"] = $"Identifier not in scope: {expr}",
                        });
                    }
                    break;
                case "stop":
                case "quit":
                    throw new AbortRunException();
                default:
                    LcJson.Emit(ProtoOut, new JsonObject { ["event"] = "error", ["message"] = $"Unknown command while paused: {cmd}" });
                    break;
            }
        }
    }

    internal static string DrainStdout()
    {
        if (UserOut == null) return "";
        string full = UserOut.ToString();
        if (UserOutCursor >= full.Length) return "";
        string delta = full.Substring(UserOutCursor);
        UserOutCursor = full.Length;
        if (delta.Length > 65536) delta = delta.Substring(0, 65536);
        return delta;
    }
}

internal static class LcJson
{
    internal static void Emit(TextWriter w, JsonObject obj)
    {
        w.WriteLine(obj.ToJsonString());
        w.Flush();
    }

    private static JsonObject DInt(long n) => new JsonObject { ["k"] = "int", ["v"] = n.ToString() };

    private static JsonObject DFloat(double d)
    {
        if (double.IsNaN(d)) return new JsonObject { ["k"] = "float", ["v"] = "NaN" };
        if (double.IsPositiveInfinity(d)) return new JsonObject { ["k"] = "float", ["v"] = "Inf" };
        if (double.IsNegativeInfinity(d)) return new JsonObject { ["k"] = "float", ["v"] = "-Inf" };
        return new JsonObject { ["k"] = "float", ["v"] = d };
    }

    private static JsonObject SerializeListDVal(ListNode head)
    {
        var nodes = new JsonArray();
        var seen = new Dictionary<ListNode, int>(ReferenceEqualityComparer.Instance);
        ListNode? cur = head;
        int? cycleTo = null;
        while (cur != null && nodes.Count < 64)
        {
            if (seen.TryGetValue(cur, out int prev)) { cycleTo = prev; break; }
            seen[cur] = nodes.Count;
            nodes.Add(DInt(cur.val));
            cur = cur.next;
        }
        var obj = new JsonObject { ["k"] = "list", ["val"] = DInt(head.val), ["nodes"] = nodes };
        if (cur != null && seen.TryGetValue(cur, out int index)) cycleTo = index;
        if (cycleTo.HasValue) obj["cycleTo"] = cycleTo.Value;
        else if (cur != null) obj["trunc"] = true;
        return obj;
    }

    private static JsonArray SerializeTreeDVal(TreeNode root)
    {
        var nodes = new JsonArray();
        var q = new Queue<TreeNode?>();
        var seen = new HashSet<TreeNode>(ReferenceEqualityComparer.Instance);
        q.Enqueue(root);
        int count = 0;
        while (q.Count > 0 && count < 64)
        {
            var cur = q.Dequeue();
            if (cur == null) { nodes.Add((JsonNode?)null); continue; }
            if (!seen.Add(cur)) { nodes.Add(new JsonObject { ["k"] = "raw", ["text"] = "<cycle>" }); continue; }
            nodes.Add(DInt(cur.val));
            count++;
            q.Enqueue(cur.left);
            q.Enqueue(cur.right);
        }
        while (nodes.Count > 0 && nodes[nodes.Count - 1] == null) nodes.RemoveAt(nodes.Count - 1);
        return nodes;
    }

    private static readonly Dictionary<int, (object data, string kind, int length)> Refs = new();
    private static int nextRef;
    internal static void ClearRefs() => Refs.Clear();

    internal static JsonObject Expand(JsonObject request)
    {
        var reply = new JsonObject { ["event"] = "expandResult", ["reqId"] = request["reqId"]?.DeepClone(), ["ref"] = request["ref"]?.DeepClone() };
        if (!Refs.TryGetValue(request["ref"]?.GetValue<int>() ?? 0, out var page))
        {
            reply["error"] = "Invalid ref";
            return reply;
        }
        int start = Math.Max(0, request["start"]?.GetValue<int>() ?? 0);
        int count = Math.Clamp(request["count"]?.GetValue<int>() ?? 32, 1, 128);
        if (page.kind == "struct")
        {
            reply["value"] = PreviewFields(page.data, 0, start, count);
            return reply;
        }
        var items = new JsonArray();
        if (page.data is IDictionary dict)
        {
            foreach (DictionaryEntry pair in dict)
            {
                if (start-- > 0) continue;
                items.Add(new JsonArray(Summarize(pair.Key, 1), Summarize(pair.Value, 1)));
                if (items.Count == count) break;
            }
        }
        else
        {
            foreach (var value in ((IEnumerable)page.data).Cast<object?>().Skip(start).Take(count))
                items.Add(Summarize(value, 1));
        }
        reply["value"] = new JsonObject { ["k"] = page.kind, ["len"] = page.length,
            [page.kind == "map" ? "entries" : "items"] = items };
        return reply;
    }

    internal static JsonNode Summarize(object? val, int depth)
    {
        var preview = Preview(val, depth);
        if (val != null && (preview["entries"] ?? preview["items"] ?? preview["fields"]) is JsonArray items
            && preview["len"]!.GetValue<int>() > items.Count)
        {
            Refs[++nextRef] = (val, preview["k"]!.GetValue<string>(), preview["len"]!.GetValue<int>());
            preview["ref"] = nextRef;
        }
        return preview;
    }

    private static JsonNode Preview(object? val, int depth)
    {
        if (val == null) return new JsonObject { ["k"] = "null" };
        switch (val)
        {
            case bool b: return new JsonObject { ["k"] = "bool", ["v"] = b };
            case sbyte i: return DInt(i);
            case byte i: return DInt(i);
            case short i: return DInt(i);
            case ushort i: return DInt(i);
            case int i: return DInt(i);
            case uint i: return new JsonObject { ["k"] = "int", ["v"] = i.ToString() };
            case long l: return DInt(l);
            case ulong ul: return new JsonObject { ["k"] = "int", ["v"] = ul.ToString() };
            case double d: return DFloat(d);
            case float f: return DFloat(f);
            case char c: return new JsonObject { ["k"] = "char", ["v"] = c.ToString(), ["code"] = (int)c };
            case string s:
                if (s.Length > 256) return new JsonObject { ["k"] = "str", ["v"] = s.Substring(0, 256), ["len"] = s.Length, ["trunc"] = true };
                return new JsonObject { ["k"] = "str", ["v"] = s };
            case ListNode ln:
                return SerializeListDVal(ln);
            case TreeNode tn:
                return new JsonObject { ["k"] = "tree", ["val"] = DInt(tn.val), ["nodes"] = SerializeTreeDVal(tn) };
        }

        var ty = val.GetType();
        string tName = ty.Name;
        // Enumerating an arbitrary IEnumerable executes the user's iterator, including yield bodies.
        if (val is IEnumerable && !ty.IsArray &&
            (ty.Assembly != typeof(List<>).Assembly && ty.Assembly != typeof(SortedSet<>).Assembly
             || ty.Namespace is not ("System.Collections" or "System.Collections.Generic")))
            return new JsonObject { ["k"] = "raw", ["t"] = tName, ["text"] = $"<{tName}>" };
        if (val is IDictionary dict)
        {
            var entries = new JsonArray();
            if (depth < 3)
            {
                int n = 0;
                foreach (DictionaryEntry de in dict)
                {
                    if (n++ >= 32) break;
                    entries.Add(new JsonArray { Summarize(de.Key, depth + 1), Summarize(de.Value, depth + 1) });
                }
            }
            return new JsonObject { ["k"] = "map", ["t"] = tName, ["len"] = dict.Count, ["entries"] = entries };
        }

        if (val is IEnumerable seq)
        {
            var items = new JsonArray();
            if (ty.GetProperty("Count")?.GetValue(val) is not int total)
            {
                if (val is not ICollection collection)
                    return new JsonObject { ["k"] = "raw", ["t"] = tName, ["text"] = $"<{tName}>" };
                total = collection.Count;
            }
            if (depth < 3)
            {
                foreach (var item in seq)
                {
                    items.Add(Summarize(item, depth + 1));
                    if (items.Count == 32) break;
                }
            }
            bool isSet = tName.StartsWith("HashSet") || tName.StartsWith("SortedSet");
            if (isSet) return new JsonObject { ["k"] = "set", ["t"] = tName, ["len"] = total, ["items"] = items };
            var res = new JsonObject { ["k"] = "seq", ["t"] = tName, ["len"] = total, ["items"] = items };
            if (tName.StartsWith("Stack")) res["sub"] = "stack";
            else if (tName.StartsWith("Queue")) res["sub"] = "queue";
            else if (tName.StartsWith("PriorityQueue")) res["sub"] = "heap";
            return res;
        }

        if (ty.Namespace == null || (!ty.Namespace.StartsWith("System") && !ty.Namespace.StartsWith("Microsoft")))
            return PreviewFields(val, depth, 0, 32);
        string text = ty.IsEnum || val is decimal ? val.ToString()! : $"<{tName}>";
        return new JsonObject { ["k"] = "raw", ["t"] = tName, ["text"] = text };
    }

    private static JsonObject PreviewFields(object value, int depth, int start, int count)
    {
        var type = value.GetType();
        var members = type.GetFields(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance);
        var fields = new JsonArray();
        if (depth < 3)
        {
            foreach (var field in members.Skip(start).Take(count))
            {
                fields.Add(new JsonArray(field.Name, Summarize(field.GetValue(value), depth + 1)));
            }
        }
        return new JsonObject { ["k"] = "struct", ["t"] = type.Name, ["len"] = members.Length, ["fields"] = fields };
    }

    internal static JsonArray SerializeList(ListNode? head)
    {
        var arr = new JsonArray();
        var seen = new HashSet<ListNode>(ReferenceEqualityComparer.Instance);
        var cur = head;
        while (cur != null)
        {
            if (arr.Count >= 100000) throw new InvalidOperationException("ListNode result exceeds node limit");
            if (!seen.Add(cur)) { arr.Add("<cycle>"); break; }
            arr.Add(cur.val);
            cur = cur.next;
        }
        return arr;
    }

    internal static JsonArray SerializeTree(TreeNode? root)
    {
        var list = new List<JsonNode?>();
        if (root == null) return new JsonArray();
        var q = new Queue<TreeNode?>();
        var seen = new HashSet<TreeNode>(ReferenceEqualityComparer.Instance);
        q.Enqueue(root);
        while (q.Count > 0)
        {
            var cur = q.Dequeue();
            if (cur == null) { list.Add(null); continue; }
            if (seen.Count >= 100000) throw new InvalidOperationException("TreeNode result exceeds node limit");
            if (!seen.Add(cur)) { list.Add("<cycle>"); continue; }
            list.Add(cur.val);
            q.Enqueue(cur.left);
            q.Enqueue(cur.right);
        }
        while (list.Count > 0 && list[^1] == null) list.RemoveAt(list.Count - 1);
        var arr = new JsonArray();
        foreach (var item in list) arr.Add(item);
        return arr;
    }

    internal static ListNode? DeserializeList(JsonNode? node)
    {
        if (node is not JsonArray arr || arr.Count == 0) return null;
        var dummy = new ListNode(0);
        var cur = dummy;
        foreach (var item in arr)
        {
            cur.next = new ListNode(item!.GetValue<int>());
            cur = cur.next;
        }
        return dummy.next;
    }

    internal static TreeNode? DeserializeTree(JsonNode? node)
    {
        if (node is not JsonArray arr || arr.Count == 0 || arr[0] == null) return null;
        var root = new TreeNode(arr[0]!.GetValue<int>());
        var q = new Queue<TreeNode>();
        q.Enqueue(root);
        int i = 1;
        while (q.Count > 0 && i < arr.Count)
        {
            var cur = q.Dequeue();
            if (i < arr.Count && arr[i] != null)
            {
                cur.left = new TreeNode(arr[i]!.GetValue<int>());
                q.Enqueue(cur.left);
            }
            i++;
            if (i < arr.Count && arr[i] != null)
            {
                cur.right = new TreeNode(arr[i]!.GetValue<int>());
                q.Enqueue(cur.right);
            }
            i++;
        }
        return root;
    }

    internal static object? DeserializeParam(string typeName, string rawLine)
    {
        var node = JsonNode.Parse(rawLine);
        return typeName switch
        {
            "integer" => node!.GetValue<int>(),
            "long" => node!.GetValue<long>(),
            "double" => node!.GetValue<double>(),
            "boolean" => node!.GetValue<bool>(),
            "string" => node!.GetValue<string>(),
            "character" => node!.GetValue<string>()[0],
            "integer[]" => node!.AsArray().Select(x => x!.GetValue<int>()).ToArray(),
            "long[]" => node!.AsArray().Select(x => x!.GetValue<long>()).ToArray(),
            "double[]" => node!.AsArray().Select(x => x!.GetValue<double>()).ToArray(),
            "boolean[]" => node!.AsArray().Select(x => x!.GetValue<bool>()).ToArray(),
            "string[]" => node!.AsArray().Select(x => x!.GetValue<string>()).ToArray(),
            "character[]" => node!.AsArray().Select(x => x!.GetValue<string>()[0]).ToArray(),
            "integer[][]" => node!.AsArray().Select(r => r!.AsArray().Select(x => x!.GetValue<int>()).ToArray()).ToArray(),
            "string[][]" => node!.AsArray().Select(r => r!.AsArray().Select(x => x!.GetValue<string>()).ToArray()).ToArray(),
            "character[][]" => node!.AsArray().Select(r => r!.AsArray().Select(x => x!.GetValue<string>()[0]).ToArray()).ToArray(),
            "list<integer>" => node!.AsArray().Select(x => x!.GetValue<int>()).ToList(),
            "list<string>" => node!.AsArray().Select(x => x!.GetValue<string>()).ToList(),
            "list<list<integer>>" => (IList<IList<int>>)node!.AsArray().Select(r => (IList<int>)r!.AsArray().Select(x => x!.GetValue<int>()).ToList()).ToList(),
            "list<list<string>>" => (IList<IList<string>>)node!.AsArray().Select(r => (IList<string>)r!.AsArray().Select(x => x!.GetValue<string>()).ToList()).ToList(),
            "ListNode" => DeserializeList(node),
            "TreeNode" => DeserializeTree(node),
            _ => node!.ToJsonString(),
        };
    }

    internal static JsonNode? SerializeReturn(string returnType, object? val)
    {
        if (returnType == "void" || val == null) return null;
        if (val is ListNode ln) return SerializeList(ln);
        if (val is TreeNode tn) return SerializeTree(tn);
        return System.Text.Json.JsonSerializer.SerializeToNode(val);
    }
}

internal sealed class LcInstrumentRewriter : CSharpSyntaxRewriter
{
    private readonly int _lineOffset;
    private readonly Stack<string> _funcStack = new();
    private readonly Stack<List<string>> _scopeStack = new();

    public LcInstrumentRewriter(int lineOffset) => _lineOffset = lineOffset;

    private List<string> CurrentVars()
    {
        var seen = new HashSet<string>();
        var list = new List<string>();
        foreach (var scope in _scopeStack)
            foreach (var v in scope)
                if (seen.Add(v)) list.Add(v);
        return list;
    }

    private StatementSyntax MakeStepStmt(SyntaxNode node)
    {
        int line = node.GetLocation().GetLineSpan().StartLinePosition.Line + 1 - _lineOffset;
        string func = _funcStack.Count > 0 ? _funcStack.Peek() : "<top>";
        var vars = CurrentVars();
        var sb = new StringBuilder();
        sb.Append($"__LcDbg.Step({line}, {SymbolDisplay.FormatLiteral(func, true)}, () => new System.Collections.Generic.Dictionary<string, object?> {{ ");
        foreach (var v in vars)
            sb.Append($"[{SymbolDisplay.FormatLiteral(v, true)}] = {v}, ");
        sb.Append("});");
        return SyntaxFactory.ParseStatement(sb.ToString());
    }

    private BlockSyntax InstrumentBlock(BlockSyntax block, IEnumerable<string>? extraVars = null)
    {
        var scope = new List<string>();
        if (extraVars != null) scope.AddRange(extraVars);
        _scopeStack.Push(scope);
        try
        {
            var newStmts = new List<StatementSyntax>();
            foreach (var stmt in block.Statements)
            {
                newStmts.Add(MakeStepStmt(stmt));
                var rewritten = (StatementSyntax)Visit(stmt)!;
                newStmts.Add(rewritten);
                if (stmt is LocalDeclarationStatementSyntax lds)
                {
                    foreach (var v in lds.Declaration.Variables)
                        scope.Add(v.Identifier.Text);
                }
            }
            return block.WithStatements(SyntaxFactory.List(newStmts));
        }
        finally
        {
            _scopeStack.Pop();
        }
    }

    public override SyntaxNode? VisitMethodDeclaration(MethodDeclarationSyntax node)
    {
        if (node.Body == null) return base.VisitMethodDeclaration(node);
        _funcStack.Push(node.Identifier.Text);
        var paramNames = node.ParameterList.Parameters.Select(p => p.Identifier.Text).ToList();
        if (!node.Modifiers.Any(SyntaxKind.StaticKeyword) && node.Parent is ClassDeclarationSyntax owner)
        {
            foreach (var field in owner.Members.OfType<FieldDeclarationSyntax>())
            {
                if (field.Modifiers.Any(SyntaxKind.StaticKeyword) || field.Modifiers.Any(SyntaxKind.ConstKeyword)) continue;
                foreach (var variable in field.Declaration.Variables)
                    paramNames.Add("this." + variable.Identifier.Text);
            }
        }
        try
        {
            var body = InstrumentBlock(node.Body, paramNames);
            var wrapped = SyntaxFactory.Block(
                SyntaxFactory.ParseStatement("__LcDbg.Enter();"),
                SyntaxFactory.TryStatement(
                    body,
                    SyntaxFactory.List<CatchClauseSyntax>(),
                    SyntaxFactory.FinallyClause(SyntaxFactory.Block(SyntaxFactory.ParseStatement("__LcDbg.Exit();")))
                )
            );
            return node.WithBody(wrapped);
        }
        finally
        {
            _funcStack.Pop();
        }
    }

    public override SyntaxNode? VisitForStatement(ForStatementSyntax node)
    {
        var extra = new List<string>();
        if (node.Declaration != null)
            foreach (var v in node.Declaration.Variables) extra.Add(v.Identifier.Text);
        var body = node.Statement is BlockSyntax b ? b : SyntaxFactory.Block(node.Statement);
        return node.WithStatement(InstrumentBlock(body, extra));
    }

    public override SyntaxNode? VisitForEachStatement(ForEachStatementSyntax node)
    {
        var extra = new[] { node.Identifier.Text };
        var body = node.Statement is BlockSyntax b ? b : SyntaxFactory.Block(node.Statement);
        return node.WithStatement(InstrumentBlock(body, extra));
    }

    public override SyntaxNode? VisitWhileStatement(WhileStatementSyntax node)
    {
        var body = node.Statement is BlockSyntax b ? b : SyntaxFactory.Block(node.Statement);
        return node.WithStatement(InstrumentBlock(body));
    }

    public override SyntaxNode? VisitIfStatement(IfStatementSyntax node)
    {
        var thenBody = node.Statement is BlockSyntax b ? b : SyntaxFactory.Block(node.Statement);
        var res = node.WithStatement(InstrumentBlock(thenBody));
        if (res.Else != null)
        {
            if (res.Else.Statement is IfStatementSyntax elseIf)
                res = res.WithElse(res.Else.WithStatement((StatementSyntax)VisitIfStatement(elseIf)!));
            else
            {
                var elseBody = res.Else.Statement is BlockSyntax eb ? eb : SyntaxFactory.Block(res.Else.Statement);
                res = res.WithElse(res.Else.WithStatement(InstrumentBlock(elseBody)));
            }
        }
        return res;
    }
}

internal sealed class CollectibleContext : AssemblyLoadContext
{
    public CollectibleContext() : base(isCollectible: true) { }
    protected override Assembly? Load(AssemblyName assemblyName) => null;
}

public static class Program
{
    private static List<MetadataReference> _refs = new();
    private const string Prelude =
        "using System;\n" +
        "using System.Collections;\n" +
        "using System.Collections.Generic;\n" +
        "using System.Linq;\n" +
        "using System.Numerics;\n" +
        "using System.Text;\n" +
        "using System.Text.RegularExpressions;\n";
    private static readonly int PreludeLines = Prelude.Count(c => c == '\n');

    public static void Main(string[] args)
    {
        __LcDbg.In = Console.In;
        __LcDbg.ProtoOut = Console.Out;

        InitReferences();
        LcJson.Emit(__LcDbg.ProtoOut, new JsonObject { ["event"] = "ready" });

        while (!__LcDbg.DaemonQuitting)
        {
            string? line = __LcDbg.In.ReadLine();
            if (line == null) break;
            line = line.Trim();
            if (line.Length == 0) continue;

            JsonObject? msg;
            try { msg = JsonNode.Parse(line) as JsonObject; }
            catch (Exception ex)
            {
                LcJson.Emit(__LcDbg.ProtoOut, new JsonObject { ["event"] = "error", ["message"] = $"Invalid JSON: {ex.Message}" });
                continue;
            }
            if (msg == null)
            {
                LcJson.Emit(__LcDbg.ProtoOut, new JsonObject { ["event"] = "error", ["message"] = "Expected JSON object" });
                continue;
            }

            string cmd = msg["cmd"]?.GetValue<string>() ?? "";
            if (cmd == "quit") break;
            if (cmd != "start")
            {
                LcJson.Emit(__LcDbg.ProtoOut, new JsonObject { ["event"] = "error", ["message"] = $"Unknown command: {cmd}" });
                continue;
            }

            HandleStart(msg);
        }
    }

    private static void InitReferences()
    {
        // Load metadata references directly from runtime shared directory — zero packs/ref needed!
        string runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string dll in Directory.GetFiles(runtimeDir, "System.*.dll")
            .Concat(new[] { Path.Combine(runtimeDir, "netstandard.dll"), Path.Combine(runtimeDir, "mscorlib.dll") }))
        {
            if (File.Exists(dll) && seen.Add(dll))
                _refs.Add(MetadataReference.CreateFromFile(dll));
        }
        // Reference this daemon assembly so user Solution sees ListNode, TreeNode, and __LcDbg.
        string selfPath = typeof(__LcDbg).Assembly.Location;
        if (!string.IsNullOrEmpty(selfPath) && File.Exists(selfPath))
            _refs.Add(MetadataReference.CreateFromFile(selfPath));
    }

    private static JsonArray RunDesign(Assembly assembly, JsonObject plan)
    {
        var type = assembly.GetType(plan["className"]!.GetValue<string>(), true)!;
        object? instance = null;
        var results = new JsonArray();
        foreach (var call in plan["calls"]!.AsArray())
        {
            var args = call!["args"]!.AsArray().Select(arg =>
                LcJson.DeserializeParam(arg!["type"]!.GetValue<string>(), arg["raw"]!.GetValue<string>())).ToArray();
            if (call["ctor"]!.GetValue<bool>())
            {
                instance = Activator.CreateInstance(type, args);
                results.Add((JsonNode?)null);
                continue;
            }
            string name = call["method"]!.GetValue<string>();
            var result = type.InvokeMember(name, BindingFlags.Public | BindingFlags.Instance |
                BindingFlags.IgnoreCase | BindingFlags.InvokeMethod, null, instance, args);
            results.Add(LcJson.SerializeReturn(call["returns"]!.GetValue<string>(), result));
        }
        return results;
    }

    private static void HandleStart(JsonObject msg)
    {
        string userCode = msg["code"]?.GetValue<string>() ?? "";
        string testCase = msg["testCase"]?.GetValue<string>() ?? "";
        var meta = msg["metaData"] as JsonObject ?? new JsonObject();
        var bps = new HashSet<int>();
        if (msg["breakpoints"] is JsonArray bpArr)
            foreach (var n in bpArr)
                if (n != null) bps.Add(n.GetValue<int>());

        string fullSource = Prelude + userCode;
        var tree = CSharpSyntaxTree.ParseText(fullSource);
        var root = tree.GetRoot();
        var rewriter = new LcInstrumentRewriter(PreludeLines);
        var instrumentedRoot = rewriter.Visit(root);
        var instrumentedTree = CSharpSyntaxTree.Create((CSharpSyntaxNode)instrumentedRoot);

        var compilation = CSharpCompilation.Create(
            $"LcSolution_{Guid.NewGuid():N}",
            new[] { instrumentedTree },
            _refs,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, optimizationLevel: OptimizationLevel.Debug)
        );

        using var ms = new MemoryStream();
        var emitResult = compilation.Emit(ms);
        if (!emitResult.Success)
        {
            var errs = emitResult.Diagnostics
                .Where(d => d.Severity == DiagnosticSeverity.Error)
                .Select(d => d.ToString());
            LcJson.Emit(__LcDbg.ProtoOut, new JsonObject
            {
                ["event"] = "exited",
                ["returnValue"] = null,
                ["stdout"] = "",
                ["error"] = string.Join("\n", errs),
            });
            return;
        }

        ms.Position = 0;
        var alc = new CollectibleContext();
        __LcDbg.Reset(bps);
        __LcDbg.UserOut = new StringWriter();
        var oldOut = Console.Out;
        var oldErr = Console.Error;
        Console.SetOut(__LcDbg.UserOut);
        Console.SetError(__LcDbg.UserOut);

        JsonNode? retVal = null;
        string? errStr = null;
        JsonObject? crashLocals = null;
        bool aborted = false;

        try
        {
            var asm = alc.LoadFromStream(ms);
            if (meta["design"] is JsonObject plan)
            {
                retVal = RunDesign(asm, plan);
            }
            else
            {
            var solType = asm.GetType("Solution") ?? throw new Exception("Class 'Solution' not found");
            string methodName = meta["name"]?.GetValue<string>() ?? throw new Exception("metaData.name missing");
            var method = solType.GetMethod(methodName, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase)
                ?? throw new Exception($"Method '{methodName}' not found on Solution");

            var paramDefs = meta["params"] as JsonArray ?? new JsonArray();
            var lines = testCase.Split('\n', StringSplitOptions.RemoveEmptyEntries);
            var invokeArgs = new object?[paramDefs.Count];
            for (int i = 0; i < paramDefs.Count; i++)
            {
                string pType = paramDefs[i]!["type"]!.GetValue<string>();
                string rawVal = i < lines.Length ? lines[i].Trim() : "null";
                invokeArgs[i] = LcJson.DeserializeParam(pType, rawVal);
            }

            var sol = Activator.CreateInstance(solType);
            object? rawRes = method.Invoke(sol, invokeArgs);
            string retType = meta["return"]?["type"]?.GetValue<string>() ?? "void";
            retVal = LcJson.SerializeReturn(retType, rawRes);
            }
        }
        catch (TargetInvocationException tie) when (tie.InnerException is __LcDbg.AbortRunException)
        {
            aborted = true;
        }
        catch (TargetInvocationException tie) when (tie.InnerException is __LcDbg.TimeLimitException)
        {
            errStr = "Time limit exceeded";
        }
        catch (TargetInvocationException tie)
        {
            errStr = tie.InnerException?.ToString() ?? tie.ToString();
            crashLocals = __LcDbg.CaptureCrashLocals();
        }
        catch (__LcDbg.AbortRunException)
        {
            aborted = true;
        }
        catch (__LcDbg.TimeLimitException)
        {
            errStr = "Time limit exceeded";
        }
        catch (Exception ex)
        {
            errStr = ex.ToString();
            crashLocals = __LcDbg.CaptureCrashLocals();
        }
        finally
        {
            Console.SetOut(oldOut);
            Console.SetError(oldErr);
            LcJson.ClearRefs();
            __LcDbg.LastGetLocals = null;
            alc.Unload();
        }

        if (aborted)
        {
            LcJson.Emit(__LcDbg.ProtoOut, new JsonObject { ["event"] = "cancelled" });
            return;
        }
        var exitEv = new JsonObject
        {
            ["event"] = "exited",
            ["returnValue"] = retVal,
            ["stdout"] = __LcDbg.DrainStdout(),
            ["error"] = errStr,
        };
        if (errStr != null && errStr != "Time limit exceeded" && __LcDbg.LastLine >= 1)
        {
            exitEv["line"] = __LcDbg.LastLine;
            if (!string.IsNullOrEmpty(__LcDbg.LastFunc)) exitEv["function"] = __LcDbg.LastFunc;
            if (crashLocals != null) exitEv["locals"] = crashLocals;
        }
        LcJson.Emit(__LcDbg.ProtoOut, exitEv);
    }
}
