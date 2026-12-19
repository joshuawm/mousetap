"""Exercise the packaged extension against a local Monaco fixture."""
import argparse
import json
import os
import re
import tempfile
from functools import partial
from time import monotonic

from playwright.sync_api import TimeoutError as PlaywrightTimeout, sync_playwright
from test_native_e2e import INVERT_TREE_JS, MOCK_GRAPHQL_RESPONSE, MOCK_LEETCODE_HTML, ROOT_DIR


DEBUG_BUTTON = "button#lc-debug-native-btn, #lc-debug-native-btn .lc-dbg-split-main"

CASES = {
    "javascript": "function answer(x) {\n  let y = x + 1;\n  return y;\n}",
    "typescript": "function answer(x: number): number {\n  let y = x + 1;\n  return y;\n}",
    "python": "class Solution:\n    def answer(self, x):\n        y = x + 1\n        return y",
    "java": "class Solution {\n public int answer(int x) {\n  int y = x + 1;\n  return y;\n }\n}",
    "go": "func answer(x int) int {\n y := x + 1\n return y\n}",
    "c": "int answer(int x) {\n int y = x + 1;\n return y;\n}",
    "cpp": "class Solution {\npublic:\n int answer(int x) {\n  int y = x + 1;\n  return y;\n }\n};",
    "rust": "impl Solution {\n pub fn answer(x: i32) -> i32 {\n  let y = x + 1;\n  let z = y * 2;\n  return z / 2;\n }\n}",
    "swift": "class Solution {\n func answer(_ x: Int) -> Int {\n  let y = x + 1\n  return y\n }\n}",
    "php": "class Solution {\n function answer($x) {\n  $y = $x + 1;\n  return $y;\n }\n}",
    "ruby": "def answer(x)\n  y = x + 1\n  return y\nend",
    "csharp": "public class Solution {\n public int Answer(int x) {\n  int y = x + 1;\n  return y;\n }\n}",
    "kotlin": "class Solution {\n fun answer(x: Int): Int {\n  val y = x + 1\n  return y\n }\n}",
    "scala": "object Solution {\n def answer(x: Int): Int = {\n  val y = x + 1\n  y\n }\n}",
    "dart": "class Solution {\n int answer(int x) {\n  int y = x + 1;\n  return y;\n }\n}",
    "elixir": "defmodule Solution do\n def answer(x) do\n  y = x + 1\n  y\n end\nend",
    "erlang": "answer(X) ->\n  Y = X + 1,\n  Y.",
    "racket": "(define (answer x)\n  (define y (+ x 1))\n  y)",
}

LIFECYCLE_CASES = {
    "python": """class Solution:
    def answer(self, x):
        if hasattr(TreeNode, 'visited'):
            raise AssertionError('TreeNode reused')
        TreeNode.visited = True
        print('ONCE')
        y = x + 1
        return y""",
    "ruby": """def answer(x)
  raise 'global reused' if $visited
  $visited = true
  puts 'ONCE'
  y = x + 1
  return y
end""",
    "cpp": CASES["cpp"].replace("  int y", '  std::cout << "ONCE" << std::endl;\n  int y'),
    "go": CASES["go"].replace(" y :=", ' println("ONCE")\n y :='),
    "dart": """class Solution {
 static bool visited = false;
 int answer(int x) {
  if (visited) throw StateError('static reused');
  visited = true;
  print('ONCE');
  int y = x + 1;
  return y;
 }
}""",
    "java": """class Solution {
 private static boolean visited;
 public int answer(int x) {
  if (visited) throw new AssertionError();
  visited = true;
  System.out.println("ONCE");
  int y = x + 1;
  return y;
 }
}""",
}


def respond(route, *, kind="integer", sample="41", code=INVERT_TREE_JS):
    if route.request.url.endswith("/graphql"):
        response = json.loads(MOCK_GRAPHQL_RESPONSE)
        question = response["data"]["question"]
        question.update(metaData=json.dumps({
            "name": "answer", "params": [{"name": "x", "type": kind}],
            "return": {"type": kind},
        }), sampleTestCase=sample, exampleTestcaseList=[sample])
        route.fulfill(json=response)
    else:
        html = MOCK_LEETCODE_HTML.replace("[4,2,7,1,3,6,9]", sample)
        route.fulfill(content_type="text/html", body=html.replace(json.dumps(INVERT_TREE_JS), json.dumps(code)))


def start_case(page, language, code, line, **fixture):
    page.route("https://leetcode.com/**", partial(respond, code=code, **fixture))
    page.goto("https://leetcode.com/problems/answer/")
    page.wait_for_function("() => window.__mockEditorState?.glyphMarginEnabled", timeout=10000)
    page.evaluate("([lang, code]) => {window.debugLanguage = lang; window.debugCode = code}", [language, code])
    page.locator(f'.mock-line[data-line="{line}"] .mock-glyph').click()
    page.wait_for_function("line => window.__mockEditorState.decorations.some(d => d.range.startLineNumber === line)", arg=line)
    panel = page.locator("#lc-debug-panel-host")
    toolbar = page.locator("#lc-debug-floating-bar")
    start = monotonic()
    page.locator(DEBUG_BUTTON).click()
    return panel, toolbar, start


def probe_watch(panel, expression):
    panel.evaluate("""(host, expression) => {
        const root = host.shadowRoot;
        root.querySelector('#p-watch-add-btn').click();
        root.querySelector('#p-watch-input').value = expression;
        root.querySelector('#p-watch-form').requestSubmit();
    }""", expression)
    row = panel.locator("#p-watches .watch-row")
    try:
        row.locator(".var-sep + :not(.val-null)").wait_for(state="attached", timeout=5000)
    except PlaywrightTimeout:
        return False
    value = row.locator(".var-sep + *")
    return value.text_content().strip() == "41" and not row.locator(".val-err").count()


def check_lifecycle(page, panel, toolbar, report, line, reusable):
    panel.evaluate("""host => {
      const root = host.shadowRoot;
      window.runtimeTrace = [];
      new MutationObserver(() => {
        window.runtimeTrace.push([root.querySelector('#p-dot').className, root.querySelector('#p-status').textContent]);
      }).observe(root.querySelector('#p-status'), {childList: true});
    }""")
    for action in ("restart", "stop", "finish"):
        if action == "stop":
            toolbar.locator("#f-stop").click()
            panel.locator("#p-dot.ready").wait_for(state="attached", timeout=3000)
            assert not toolbar.is_visible()
            page.locator(".cm-content").evaluate("field => field.textContent = '50'")
        if action == "finish":
            next_line = page.locator(f'.mock-line[data-line="{line + 1}"] .mock-glyph')
            next_line.click()
            panel.locator("#p-bps .bp-row").nth(1).wait_for(state="attached")
            toolbar.locator("#f-continue").click()
            wait_line(panel, line + 1)
            next_line.click()
            panel.locator("#p-bps .bp-row").nth(1).wait_for(state="detached")
            toolbar.locator("#f-continue").click()
            check_result(panel, "51")
            if report["language"] in LIFECYCLE_CASES:
                output = panel.locator("#p-console").text_content()
                assert output.strip() == "ONCE", repr(output)
            page.locator(".cm-content").evaluate("field => field.textContent = '41'")
            page.evaluate("window.debugCode = window.debugCode.replace('+ 1', '+ 2').replace('(+ x 1)', '(+ x 2)')")
        page.evaluate("window.runtimeTrace = []")
        button = toolbar.locator("#f-restart") if action == "restart" else page.locator(DEBUG_BUTTON)
        started = monotonic()
        button.evaluate("button => button.click()")
        panel.locator("#p-dot:is(.paused,.done,.error)").wait_for(state="attached", timeout=120000)
        report[action + "_ms"] = round((monotonic() - started) * 1000)
        trace = page.evaluate("window.runtimeTrace")
        assert trace and trace[-1][1].endswith(f"line {line}"), (action, trace)
        reused = any("existing runtime" in text or "已复用运行环境" in text for _, text in trace)
        assert reused == reusable, (action, trace)
        if reusable:
            assert all("starting" not in state for state, _ in trace), (action, trace)
    report["lifecycle"] = True


def audit(page, language, report, deep=False, pause_seconds=0, lifecycle=False, reusable=False):
    code = LIFECYCLE_CASES.get(language, CASES[language]) if lifecycle else CASES[language]
    line = next(index for index, text in enumerate(code.splitlines(), 1) if "+" in text)
    panel, toolbar, start = start_case(page, language, code, line)
    for attempt in range(4 if language == "dart" else 2):
        page.wait_for_function("""() => {
          const root = document.querySelector('#lc-debug-panel-host').shadowRoot;
          const status = root.querySelector('#p-status').textContent;
          return (status.includes('Paused') && !window.__awaitingStep)
            || root.querySelector('#p-result').getClientRects().length > 0;
        }""", timeout=90000)
        if panel.locator("#p-result").is_visible():
            break
        status = panel.locator("#p-status").text_content()
        if attempt == 0:
            report["paused"] = status
            if not status.endswith(f"line {line}"):
                raise AssertionError(status)
            report["breakpoint"] = True
            report["first_pause_ms"] = round((monotonic() - start) * 1000)
            if lifecycle:
                check_lifecycle(page, panel, toolbar, report, line, reusable)
            if pause_seconds:
                page.wait_for_timeout(pause_seconds * 1000)
                report["pause_seconds"] = pause_seconds
            report["locals"] = panel.locator("#p-vars").inner_text()[:120]
            if deep:
                name = {"php": "$x", "erlang": "X"}.get(language, "x")
                report["local"] = bool(re.search(rf"(?m)^{re.escape(name)}\s*=\s*41$", report["locals"]))
                report["watch"] = probe_watch(panel, name)
                report["watch_text"] = panel.locator("#p-watches").inner_text()[:120]
        else:
            report.setdefault("step_stops", []).append(status)
            report["after_step"] = status
            report["step"] = status.endswith(f"line {line + 1}")
            if language != "dart" or status != report["paused"] or attempt == 3:
                toolbar.locator("#f-continue").click()
                break
        panel.locator("#p-status").evaluate("""element => {
          window.__awaitingStep = true;
          const observer = new MutationObserver(() => {
            window.__awaitingStep = false;
            observer.disconnect();
          });
          observer.observe(element, {childList: true, characterData: true, subtree: true});
        }""")
        toolbar.locator("#f-over").click(timeout=3000)
    result = panel.locator("#p-result")
    result.wait_for(state="visible", timeout=30000)
    report["output"] = result.inner_text().strip()[:300]
    report["correct"] = report["output"].split()[-1:] == ["43" if lifecycle else "42"]


EXPECTED = {"integer[]": "[6,2,7]", "ListNode": "[5,3,7]", "TreeNode": "[5,2,8]"}
FIELDS = ("x[0]", "x.next.val", "x.right.val")


def structure_source(language, kind):
    index = list(EXPECTED).index(kind)
    field = FIELDS[index]
    java_type = ("int[]", "ListNode", "TreeNode")[index]
    pointer = ("x[0]", "x->next->val", "x->right->val")[index]
    cpp_type = ("vector<int>", "ListNode*", "TreeNode*")[index]
    go_type = ("[]int", "*ListNode", "*TreeNode")[index]
    go_field = ("x[0]", "x.Next.Val", "x.Right.Val")[index]
    swift_type = ("[Int]", "ListNode?", "TreeNode?")[index]
    nullable = ("x[0]", "x!.next!.val", "x!.right!.val")[index]
    rust_type = ("Vec<i32>", "Option<Box<ListNode>>", "Option<Rc<RefCell<TreeNode>>>")[index]
    rust_field = ("x[0]", "x.as_mut().unwrap().next.as_mut().unwrap().val",
                  "x.as_ref().unwrap().borrow().right.as_ref().unwrap().borrow_mut().val")[index]
    scala_type = ("Array[Int]", "ListNode", "TreeNode")[index]
    scala_field = ("x(0)", "x.next.x", "x.right.value")[index]
    kotlin_type = ("IntArray", "ListNode?", "TreeNode?")[index]
    kotlin_field = ("x[0]", "x!!.next!!.`val`", "x!!.right!!.`val`")[index]
    dart_type = ("List<int>", "ListNode?", "TreeNode?")[index]
    erlang = ("[hd(X) + 1 | tl(X)]",
              "X#list_node{next = (X#list_node.next)#list_node{val = (X#list_node.next)#list_node.val + 1}}",
              "X#tree_node{right = (X#tree_node.right)#tree_node{val = (X#tree_node.right)#tree_node.val + 1}}")[index]
    elixir = ("[hd(x) + 1 | tl(x)]", "update_in(x.next.val, &(&1 + 1))",
              "update_in(x.right.val, &(&1 + 1))")[index]
    racket = ("(cons (+ 1 (car x)) (cdr x))",
              "(set-list-node-val! (list-node-next x) (+ 1 (list-node-val (list-node-next x))))",
              "(set-tree-node-val! (tree-node-right x) (+ 1 (tree-node-val (tree-node-right x))))")[index]
    c_signature = ("int* answer(int* x, int xSize, int* returnSize)",
                   "struct ListNode* answer(struct ListNode* x)",
                   "struct TreeNode* answer(struct TreeNode* x)")[index]
    size = " *returnSize = xSize;\n" if index == 0 else ""
    sources = {
        "javascript": f"function answer(x) {{\n @{field} += 1;\n return x;\n}}",
        "typescript": f"function answer(x: any): any {{\n @{field} += 1;\n return x;\n}}",
        "python": f"class Solution:\n    def answer(self, x):\n        @{field} += 1\n        return x",
        "java": f"class Solution {{\n public {java_type} answer({java_type} x) {{\n  @{field} += 1;\n  return x;\n }}\n}}",
        "csharp": f"public class Solution {{\n public {java_type} Answer({java_type} x) {{\n  @{field} += 1;\n  return x;\n }}\n}}",
        "cpp": f"class Solution {{\npublic:\n {cpp_type} answer({cpp_type} x) {{\n  @{pointer} += 1;\n  return x;\n }}\n}};",
        "c": f"{c_signature} {{\n @{pointer} += 1;\n{size} return x;\n}}",
        "go": f"func answer(x {go_type}) {go_type} {{\n @{go_field} += 1\n return x\n}}",
        "php": f"class Solution {{\n function answer($x) {{\n  @${pointer} += 1;\n  return $x;\n }}\n}}",
        "ruby": f"def answer(x)\n  @{field} += 1\n  return x\nend",
        "swift": f"class Solution {{\n func answer(_ input: {swift_type}) -> {swift_type} {{\n  var x = input\n  @{nullable} += 1\n  return x\n }}\n}}",
        "rust": f"impl Solution {{\n pub fn answer(mut x: {rust_type}) -> {rust_type} {{\n  @{rust_field} += 1;\n  x\n }}\n}}",
        "kotlin": f"class Solution {{\n fun answer(x: {kotlin_type}): {kotlin_type} {{\n  @{kotlin_field} += 1\n  return x\n }}\n}}",
        "scala": f"object Solution {{\n def answer(x: {scala_type}): {scala_type} = {{\n  @{scala_field} += 1\n  x\n }}\n}}",
        "dart": f"class Solution {{\n {dart_type} answer({dart_type} x) {{\n  @{nullable} += 1;\n  return x;\n }}\n}}",
        "erlang": f"answer(X) ->\n  @Y = {erlang},\n  Y.",
        "elixir": f"defmodule Solution do\n def answer(x) do\n  @y = {elixir}\n  y\n end\nend",
        "racket": f"(define (answer x)\n  @{racket}\n  x)" if index else f"(define (answer x)\n  @(define y {racket})\n  y)",
    }
    prefix, body = sources[language].split("@")
    return prefix + body, prefix.count("\n") + 1


def structure_case(page, language, kind):
    nested = kind.endswith(":begin")
    kind = kind.removesuffix(":begin")
    code, line = structure_source(language, kind)
    if nested:
        mutation = code.splitlines()[line - 1].strip()
        code = f"(define (answer x)\n  (define y (begin {mutation} x))\n  y)"
    panel, toolbar, _ = start_case(page, language, code, line, kind=kind, sample="[5,2,7]")
    wait_line(panel, line)
    for attempt in range(3 if nested else 1):
        if nested:
            panel.locator("#p-status").evaluate("""status => {
                window.resumeObserved = false;
                const observer = new MutationObserver(() => {
                    window.resumeObserved = true;
                    observer.disconnect();
                });
                observer.observe(status, {childList: true, characterData: true, subtree: true});
            }""")
        toolbar.locator("#f-continue").click()
        if not nested:
            break
        page.wait_for_function("""() => {
            const root = document.querySelector('#lc-debug-panel-host').shadowRoot;
            return root.querySelector('#p-result').getClientRects().length ||
                (window.resumeObserved && root.querySelector('#p-status').textContent.includes('Paused'));
        }""", timeout=15000)
        if panel.locator("#p-result").is_visible():
            break
        wait_line(panel, line)
    else:
        raise AssertionError("Still paused after three Continue commands")
    return check_result(panel, EXPECTED[kind])


def wait_line(panel, line):
    status = panel.locator("#p-status").filter(has_text=re.compile(rf"Paused .*line {line}$"))
    status.or_(panel.locator("#p-result")).filter(visible=True).first.wait_for(timeout=90000)
    if not status.count():
        raise AssertionError(panel.locator("#p-result").inner_text()[:200])


def check_result(panel, expected):
    result = panel.locator("#p-result")
    result.wait_for(state="visible", timeout=15000)
    text = result.inner_text().replace(" ", "")
    if expected not in text.splitlines():
        raise AssertionError(text[:200])
    return True


def recursion_case(page, language):
    if language == "javascript":
        code = "function answer(x) {\n  if (x === 0) return 0;\n  let y = answer(x - 1);\n  return y + 1;\n}"
        line = 3
    else:
        code = "class Solution:\n    def answer(self, x):\n        if x == 0: return 0\n        y = self.answer(x - 1)\n        return y + 1"
        line = 4
    panel, toolbar, _ = start_case(page, language, code, line, sample="1")
    wait_line(panel, line)
    toolbar.locator("#f-into").click()
    wait_line(panel, line - 1)
    if not re.search(r"(?m)^x\s*=\s*0$", panel.locator("#p-vars").inner_text()):
        raise AssertionError("Missing child frame x=0")
    toolbar.locator("#f-out").click()
    wait_line(panel, line + 1)
    toolbar.locator("#f-continue").click()
    return check_result(panel, "1")


def expansion_case(page, language, report):
    code, line = structure_source(language, "integer[]")
    values = list(range(1000, 1096))
    panel, toolbar, _ = start_case(page, language, code, line, kind="integer[]", sample=json.dumps(values))
    wait_line(panel, line)
    variables = panel.locator("#p-vars")
    report["preview"] = variables.inner_text()[:120]
    row = variables.locator(".kv-row").filter(
        has=page.locator(".var-name").filter(has_text=re.compile(r"^(?:x|X|\$x)$"))
    ).first
    row.locator(".dv-expandable").first.click(timeout=3000)
    indices = row.locator(".dv-idx")
    indices.first.wait_for(state="attached", timeout=5000)
    report["initial_items"] = indices.count()
    report["pages"] = 0
    while indices.count() < len(values):
        loaded = indices.count()
        more = row.locator(".dv-more-btn").first
        if not more.count():
            raise AssertionError(f"No page available after {loaded} items")
        more.click(timeout=3000)
        indices.nth(loaded).wait_for(state="attached", timeout=5000)
        report["pages"] += 1
    pairs = indices.evaluate_all("""labels => labels.map(label => [
        label.textContent, label.parentElement.innerText
    ])""")
    if len(pairs) != len(values):
        raise AssertionError(f"Expected {len(values)} items, got {len(pairs)}")
    for index, (label, text) in enumerate(pairs):
        if label != f"[{index}]" or not re.search(rf"\b{values[index]}\b", text):
            raise AssertionError(f"Unexpected item {index}: {text}")
    report["last_item"] = pairs[-1][-1]
    toolbar.locator("#f-continue").click()
    values[0] += 1
    return check_result(panel, json.dumps(values, separators=(",", ":")))


TREE_FRAMES = {
    "javascript": """function answer(x) {
    const marker = x.val + 10;
    if (x.left) answer(x.left);
    if (x.right) answer(x.right);
    return x;
}""",
    "typescript": """function answer(x: TreeNode): TreeNode {
    const marker = x.val + 10;
    if (x.left) answer(x.left);
    if (x.right) answer(x.right);
    return x;
}""",
    "python": """class Solution:
    def answer(self, x):
        marker = x.val + 10
        self.records = marker
        if x.left: self.answer(x.left)
        if x.right: self.answer(x.right)
        return x""",
    "java": """class Solution {
    private int records;
    public TreeNode answer(TreeNode x) {
        int marker = x.val + 10;
        records = marker;
        if (x.left != null) answer(x.left);
        if (x.right != null) answer(x.right);
        return x;
    }
}""",
    "cpp": """class Solution {
    int records = 0;
public:
    TreeNode* answer(TreeNode* x) {
        int marker = x->val + 10;
        records = marker;
        if (x->left) answer(x->left);
        if (x->right) answer(x->right);
        return x;
    }
};""",
    "c": """struct TreeNode* answer(struct TreeNode* x) {
    int marker = x->val + 10;
    if (x->left) answer(x->left);
    if (x->right) answer(x->right);
    return x;
}""",
    "go": """func answer(x *TreeNode) *TreeNode {
    marker := x.Val + 10
    if x.Left != nil { answer(x.Left) }
    if x.Right != nil { answer(x.Right) }
    _ = marker
    return x
}""",
    "csharp": """public class Solution {
    private int records;
    public TreeNode Answer(TreeNode x) {
        int marker = x.val + 10;
        records = marker;
        if (x.left != null) Answer(x.left);
        if (x.right != null) Answer(x.right);
        return x;
    }
}""",
    "swift": """class Solution {
    private var records = 0
    func answer(_ x: TreeNode?) -> TreeNode? {
        let marker = x!.val + 10
        records = marker
        if x!.left != nil { _ = answer(x!.left) }
        if x!.right != nil { _ = answer(x!.right) }
        return x
    }
}""",
    "rust": """impl Solution {
    pub fn answer(x: Option<Rc<RefCell<TreeNode>>>) -> Option<Rc<RefCell<TreeNode>>> {
        let marker = x.as_ref().unwrap().borrow().val + 10;
        if let Some(left) = x.as_ref().unwrap().borrow().left.clone() { Self::answer(Some(left)); }
        if let Some(right) = x.as_ref().unwrap().borrow().right.clone() { Self::answer(Some(right)); }
        x
    }
}""",
    "php": """class Solution {
    private $records;
    function answer($x) {
        $marker = $x->val + 10;
        $this->records = $marker;
        if ($x->left) { $this->answer($x->left); }
        if ($x->right) { $this->answer($x->right); }
        return $x;
    }
}""",
    "ruby": """def answer(x)
    marker = x.val + 10
    @records = marker
    if x.left then answer(x.left) end
    if x.right then answer(x.right) end
    return x
end""",
    "kotlin": """class Solution {
    private var records = 0
    fun answer(x: TreeNode?): TreeNode? {
        val marker = x!!.`val` + 10
        records = marker
        if (x.left != null) answer(x.left)
        if (x.right != null) answer(x.right)
        return x
    }
}""",
    "scala": """object Solution {
    private var records = 0
    def answer(x: TreeNode): TreeNode = {
        val marker = x.value + 10
        records = marker
        if (x.left != null) answer(x.left)
        if (x.right != null) answer(x.right)
        x
    }
}""",
    "dart": """class Solution {
    int records = 0;
    TreeNode? answer(TreeNode? x) {
        int marker = x!.val + 10;
        records = marker;
        if (x.left != null) answer(x.left);
        if (x.right != null) answer(x.right);
        return x;
    }
}""",
    "erlang": """answer(X) ->
    Marker = X#tree_node.val + 10,
    case X#tree_node.left of null -> ok; Left -> answer(Left) end,
    case X#tree_node.right of null -> ok; Right -> answer(Right) end,
    X.""",
    "elixir": """defmodule Solution do
    def answer(x) do
        marker = x.val + 10
        if x.left, do: answer(x.left)
        if x.right, do: answer(x.right)
        x
    end
end""",
    "racket": """(define (answer x)
  (define marker (+ (tree-node-val x) 10))
  (when (tree-node-left x) (answer (tree-node-left x)))
  (when (tree-node-right x) (answer (tree-node-right x)))
  x)""",
}


def tree_frames(page, language, report):
    code = TREE_FRAMES[language]
    line = next(index for index, text in enumerate(code.splitlines(), 1) if "left" in text.lower())
    panel, toolbar, _ = start_case(page, language, code, line, kind="TreeNode", sample="[1,null,2,3]")
    variables = panel.locator("#p-vars")
    frames = report["frames"] = []
    for _ in range(16):
        panel.locator("#p-status").filter(has_text=re.compile(r"Paused .*line \d+$")).or_(
            panel.locator("#p-result")).filter(visible=True).first.wait_for(timeout=90000)
        if panel.locator("#p-result").is_visible():
            report["correct"] = check_result(panel, "[1,null,2,3]")
            break
        rows = variables.locator(".var-row").evaluate_all("""rows => rows.map(row => ({
            name: row.querySelector('.var-name').textContent,
            text: row.innerText.replace(/\\s/g, ''),
            fields: [...row.querySelectorAll('.dv-tree-field')].map(field => field.textContent)
        }))""")
        frames.append(rows)
        previous = variables.locator(".var-row, .empty-state").first.element_handle()
        toolbar.locator("#f-continue").click()
        page.wait_for_function("previous => !previous.isConnected", arg=previous, timeout=10000)
    expected = [["val = 1", "left = null", "right = TreeNode(2)"],
                ["val = 2", "left = TreeNode(3)", "right = null"],
                ["val = 3", "left = null", "right = null"]]
    observed = []
    report["local"] = bool(frames)
    report["member"] = None if "records" not in code else bool(frames)
    report["tree"] = True
    for rows in frames:
        fields = next((row["fields"] for row in rows if row["name"].lower().lstrip("$") == "x"), [])
        if fields not in expected:
            report["tree"] = False
            continue
        value = 11 + expected.index(fields)
        report["local"] &= any(row["text"].lower().lstrip("$") == f"marker={value}" for row in rows)
        if fields not in observed:
            observed.append(fields)
        if report["member"] is not None:
            report["member"] &= any(row["text"].endswith(f"records={10 + len(observed)}") for row in rows)
    report["tree"] &= observed == expected
    if report["tree"] and report["local"] and report["member"] is not False:
        report["pauses"] = len(report.pop("frames"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pause-seconds", type=int, default=0, help="Wait at the first breakpoint before stepping")
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--profile", choices=["store", "full", "dev"], default="full")
    parser.add_argument("--lifecycle", action="store_true", help="Check restart, stop/start, and edited code after exit")
    parser.add_argument("--expand", action="store_true", help="Verify a 96-element array on Expand-capable runtimes")
    parser.add_argument("--tree-frames", action="store_true", help="Check recursive TreeNode parameters, locals and fields")
    parser.add_argument("--deep", action="store_true", help="Check locals, Watch and structures; also recursion for JS and Python")
    args = parser.parse_args()
    if args.tree_frames and (args.expand or args.lifecycle or args.deep):
        parser.error("Run --tree-frames separately")
    build = ROOT_DIR / "dist" / args.profile
    registry = (build / "registry.js").read_text().split("globalThis.LC_LANGUAGES =", 1)[1].strip().removesuffix(";")
    available = json.loads(registry)
    selected = args.languages or list(available)
    if args.expand and not args.languages:
        selected = [name for name in selected if available[name]["capabilities"]["expand"]]
    if args.expand and (args.deep or args.lifecycle):
        parser.error("Run --expand separately from --deep and --lifecycle")
    if set(selected) - (available.keys() & CASES.keys()):
        parser.error("Missing fixture or language not in build")
    failed = []
    with sync_playwright() as playwright:
        for language in selected:
            structures = list(EXPECTED)
            if language == "racket":
                structures.extend(["ListNode:begin", "TreeNode:begin"])
            if language in ("javascript", "python"):
                structures.append("recursion")
            report = {"language": language, "breakpoint": False, "step": False, "correct": False}
            with tempfile.TemporaryDirectory() as profile:
                context = playwright.chromium.launch_persistent_context(profile, headless=False, executable_path=os.getenv("LC_CHROMIUM"), args=[
                    f"--disable-extensions-except={build}", f"--load-extension={build}",
                ])
                try:
                    page = context.new_page()
                    if args.tree_frames:
                        report = {"language": language}
                        tree_frames(page, language, report)
                    elif args.expand:
                        report = {"language": language, "expanded": False}
                        report["expanded"] = expansion_case(page, language, report)
                    else:
                        audit(page, language, report, args.deep, args.pause_seconds, args.lifecycle,
                              available[language]["capabilities"]["reuseAfterExit"])
                    if args.deep:
                        for kind in structures:
                            page.close()
                            page = context.new_page()
                            try:
                                report[kind] = (recursion_case(page, language) if kind == "recursion"
                                                else structure_case(page, language, kind))
                            except Exception as error:
                                report[kind] = False
                                report[kind + "_error"] = str(error)[:200]
                except Exception as error:
                    report["error"] = str(error)[:300]
                finally:
                    context.close()
            print(json.dumps(report, ensure_ascii=False), flush=True)
            required = ["expanded"] if args.expand else ["breakpoint", "step", "correct"]
            if args.tree_frames:
                required = ["tree", "local", "correct"]
                if "records" in TREE_FRAMES[language]:
                    required.append("member")
            if args.lifecycle:
                required.append("lifecycle")
            if args.deep:
                required.extend(["local", "watch"])
                required.extend(structures)
            if "error" in report or not all(report.get(key) for key in required):
                failed.append(language)
    if failed:
        raise SystemExit("Needs investigation: " + ", ".join(failed))


if __name__ == "__main__":
    main()
