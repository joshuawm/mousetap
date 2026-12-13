// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors

package main

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/parser"
	"go/printer"
	"go/token"
	"strconv"
	"strings"
)

var knownStdlibImports = map[string]string{
	"fmt":     "fmt",
	"sort":    "sort",
	"math":    "math",
	"bits":    "math/bits",
	"big":     "math/big",
	"rand":    "math/rand",
	"strings": "strings",
	"strconv": "strconv",
	"bytes":   "bytes",
	"unicode": "unicode",
	"utf8":    "unicode/utf8",
	"heap":    "container/heap",
	"list":    "container/list",
	"ring":    "container/ring",
	"regexp":  "regexp",
	"cmp":     "cmp",
	"slices":  "lcdebug/lcslices",
	"maps":    "lcdebug/lcmaps",
}

// debugEntryFuncName is the name user-level `func main` is renamed to, so that
// yaegi's implicit "execute func main on Eval" never fires and the session can
// invoke the user entry point exactly once.
const debugEntryFuncName = "__lc_user_main"

// debugLineFile is the filename used in //line directives emitted into the
// instrumented source. Leading slash keeps it stable when the interpreter is
// given a nested source path.
const debugLineFile = "/solution.go"

type instrumentResult struct {
	Code          string
	UserLineCount int
	HasTreeNode   bool
	HasListNode   bool
	RenamedMain   bool
}

func hasPackageDecl(src string) bool {
	s := src
	for {
		s = strings.TrimSpace(s)
		if strings.HasPrefix(s, "//") {
			nl := strings.IndexByte(s, '\n')
			if nl < 0 {
				return false
			}
			s = s[nl+1:]
			continue
		}
		if strings.HasPrefix(s, "/*") {
			end := strings.Index(s, "*/")
			if end < 0 {
				return false
			}
			s = s[end+2:]
			continue
		}
		break
	}
	return strings.HasPrefix(s, "package ") || strings.HasPrefix(s, "package\t")
}

func instrumentUserCode(rawCode string) (*instrumentResult, error) {
	normalized := strings.ReplaceAll(rawCode, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	var userLineCount int
	if strings.HasSuffix(normalized, "\n") {
		userLineCount = strings.Count(normalized, "\n")
	} else {
		userLineCount = strings.Count(normalized, "\n") + 1
		normalized += "\n"
	}

	lineOffset := 0
	src := normalized
	if !hasPackageDecl(src) {
		src = "package main\n" + src
		lineOffset = 1
	}

	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "solution.go", src, 0)
	if err != nil {
		return nil, userParseError(err, lineOffset)
	}

	// Track existing imports and top-level type declarations.
	existingImports := map[string]bool{}
	hasTreeNode := false
	hasListNode := false
	for _, decl := range file.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok {
			continue
		}
		if gd.Tok == token.IMPORT {
			for _, spec := range gd.Specs {
				if is, ok := spec.(*ast.ImportSpec); ok {
					p, _ := strconv.Unquote(is.Path.Value)
					if p == "slices" {
						is.Name = ast.NewIdent("lcdebug_slices")
						is.Path.Value = `"lcdebug/lcslices"`
						p = "lcdebug/lcslices"
					} else if p == "maps" {
						is.Name = ast.NewIdent("lcdebug_maps")
						is.Path.Value = `"lcdebug/lcmaps"`
						p = "lcdebug/lcmaps"
					}
					existingImports[p] = true
				}
			}
		} else if gd.Tok == token.TYPE {
			for _, spec := range gd.Specs {
				if ts, ok := spec.(*ast.TypeSpec); ok {
					if ts.Name.Name == "TreeNode" {
						hasTreeNode = true
					} else if ts.Name.Name == "ListNode" {
						hasListNode = true
					}
				}
			}
		}
	}

	// Detect referenced stdlib packages that were not explicitly imported (LeetCode Go pre-imports them).
	neededImports := map[string]bool{}
	ast.Inspect(file, func(n ast.Node) bool {
		if sel, ok := n.(*ast.SelectorExpr); ok {
			if id, ok := sel.X.(*ast.Ident); ok {
				if path, known := knownStdlibImports[id.Name]; known {
					if !existingImports[path] {
						neededImports[path] = true
					}
					if path == "lcdebug/lcslices" {
						id.Name = "lcdebug_slices"
					} else if path == "lcdebug/lcmaps" {
						id.Name = "lcdebug_maps"
					}
				}
			}
		}
		return true
	})

	inst := &astInstrumentor{
		fset:          fset,
		lineOffset:    lineOffset,
		userLineCount: userLineCount,
	}

	// Instrument all top-level function declarations.
	renamedMain := false
	for _, decl := range file.Decls {
		if fd, ok := decl.(*ast.FuncDecl); ok && fd.Body != nil {
			fnName := fd.Name.Name
			if fd.Recv == nil && fnName == "main" {
				// Rename user main so the interpreter's implicit "run main on
				// Eval" never executes it; the session calls it exactly once.
				fd.Name.Name = debugEntryFuncName
				renamedMain = true
				fnName = debugEntryFuncName
			}
			scope := collectFuncScope(fd.Recv, fd.Type)
			fd.Body = inst.instrumentFuncBody(fd.Body, scope, fnName)
		}
	}

	// Build extra imports & type aliases to prepend after package decl.
	var newDecls []ast.Decl
	impSpecs := []ast.Spec{
		&ast.ImportSpec{
			Name: ast.NewIdent("lcdebug_rt"),
			Path: &ast.BasicLit{Kind: token.STRING, Value: `"lcdebug/rt"`},
		},
	}
	for path := range neededImports {
		spec := &ast.ImportSpec{
			Path: &ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(path)},
		}
		if path == "lcdebug/lcslices" {
			spec.Name = ast.NewIdent("lcdebug_slices")
		} else if path == "lcdebug/lcmaps" {
			spec.Name = ast.NewIdent("lcdebug_maps")
		}
		impSpecs = append(impSpecs, spec)
	}
	newDecls = append(newDecls, &ast.GenDecl{
		Tok:   token.IMPORT,
		Specs: impSpecs,
	})

	// Keep existing imports first (Go requires all imports before other decls).
	var otherDecls []ast.Decl
	for _, decl := range file.Decls {
		if gd, ok := decl.(*ast.GenDecl); ok && gd.Tok == token.IMPORT {
			newDecls = append(newDecls, decl)
		} else {
			otherDecls = append(otherDecls, decl)
		}
	}

	// Add type aliases for TreeNode / ListNode if user didn't declare them.
	if !hasTreeNode {
		newDecls = append(newDecls, &ast.GenDecl{
			Tok: token.TYPE,
			Specs: []ast.Spec{
				&ast.TypeSpec{
					Name:   ast.NewIdent("TreeNode"),
					Assign: token.Pos(1),
					Type: &ast.SelectorExpr{
						X:   ast.NewIdent("lcdebug_rt"),
						Sel: ast.NewIdent("TreeNode"),
					},
				},
			},
		})
	}
	if !hasListNode {
		newDecls = append(newDecls, &ast.GenDecl{
			Tok: token.TYPE,
			Specs: []ast.Spec{
				&ast.TypeSpec{
					Name:   ast.NewIdent("ListNode"),
					Assign: token.Pos(1),
					Type: &ast.SelectorExpr{
						X:   ast.NewIdent("lcdebug_rt"),
						Sel: ast.NewIdent("ListNode"),
					},
				},
			},
		})
	}

	// Prevent unused import error if user code has no functions.
	newDecls = append(newDecls, &ast.GenDecl{
		Tok: token.VAR,
		Specs: []ast.Spec{
			&ast.ValueSpec{
				Names: []*ast.Ident{ast.NewIdent("_")},
				Values: []ast.Expr{
					&ast.SelectorExpr{
						X:   ast.NewIdent("lcdebug_rt"),
						Sel: ast.NewIdent("Enter"),
					},
				},
			},
		},
	})

	file.Decls = append(newDecls, otherDecls...)

	var buf bytes.Buffer
	if err := printer.Fprint(&buf, token.NewFileSet(), file); err != nil {
		return nil, fmt.Errorf("print instrumented AST: %w", err)
	}

	code := addLineDirectives(buf.String(), file, fset, lineOffset, userLineCount)

	return &instrumentResult{
		Code:          code,
		UserLineCount: userLineCount,
		HasTreeNode:   hasTreeNode,
		HasListNode:   hasListNode,
		RenamedMain:   renamedMain,
	}, nil
}

// addLineDirectives re-parses the printed instrumented code and splices
// "//line <file>:<userline>" comments before every statement (and declaration)
// whose original user position is known. The interpreter then reports compile
// errors and panic positions in user coordinates.
func addLineDirectives(code string, fileA *ast.File, fsetA *token.FileSet, lineOffset, userLineCount int) string {
	fsetB := token.NewFileSet()
	fileB, err := parser.ParseFile(fsetB, "inst.go", code, 0)
	if err != nil {
		return code // should not happen; fall back to untagged code
	}

	// The printed AST and the instrumented AST have identical structure (the
	// printer only reformats), so a pre-order walk of both yields node pairs in
	// lockstep.
	var stmtsA []token.Position
	ast.Inspect(fileA, func(n ast.Node) bool {
		switch n.(type) {
		case ast.Stmt, ast.Decl:
			stmtsA = append(stmtsA, fsetA.Position(n.Pos()))
		}
		return true
	})
	var stmtsB []token.Position
	ast.Inspect(fileB, func(n ast.Node) bool {
		switch n.(type) {
		case ast.Stmt, ast.Decl:
			stmtsB = append(stmtsB, fsetB.Position(n.Pos()))
		}
		return true
	})
	if len(stmtsA) != len(stmtsB) || len(stmtsA) == 0 {
		return code
	}

	lineUser := map[int]int{}
	for i := range stmtsA {
		pa := stmtsA[i]
		if !pa.IsValid() {
			continue
		}
		u := pa.Line - lineOffset
		if u < 1 || u > userLineCount {
			continue
		}
		out := stmtsB[i].Line
		if out < 1 {
			continue
		}
		if _, exists := lineUser[out]; !exists {
			lineUser[out] = u
		}
	}
	if len(lineUser) == 0 {
		return code
	}

	lines := strings.Split(code, "\n")
	var sb strings.Builder
	// A directive at the very top pins the whole file (imports, aliases,
	// declarations) to one interpreter source name; without it yaegi's gta
	// treats symbols across //line regions as different packages and fails
	// with "constant definition loop" or "incomplete type" panics.
	sb.WriteString("//line ")
	sb.WriteString(debugLineFile)
	sb.WriteString(":1\n")
	current := 1
	for i, ln := range lines {
		lineNo := i + 1
		if u, ok := lineUser[lineNo]; ok && u != current {
			sb.WriteString("//line ")
			sb.WriteString(debugLineFile)
			sb.WriteByte(':')
			sb.WriteString(strconv.Itoa(u))
			sb.WriteByte('\n')
			current = u
		}
		sb.WriteString(ln)
		if i < len(lines)-1 {
			sb.WriteByte('\n')
		}
	}
	return sb.String()
}

type astInstrumentor struct {
	fset          *token.FileSet
	lineOffset    int
	userLineCount int
	tmpCount      int
}

func (a *astInstrumentor) userLine(pos token.Pos) int {
	if !pos.IsValid() {
		return 0
	}
	ln := a.fset.Position(pos).Line - a.lineOffset
	if ln < 1 || ln > a.userLineCount {
		return 0
	}
	return ln
}

func addVars(scope []string, names ...string) []string {
	existing := make(map[string]bool, len(scope))
	for _, s := range scope {
		existing[s] = true
	}
	out := make([]string, len(scope), len(scope)+len(names))
	copy(out, scope)
	for _, n := range names {
		if n == "" || n == "_" || strings.HasPrefix(n, "__dbg") || existing[n] {
			continue
		}
		existing[n] = true
		out = append(out, n)
	}
	return out
}

func collectFieldNames(fl *ast.FieldList) []string {
	if fl == nil {
		return nil
	}
	var names []string
	for _, f := range fl.List {
		for _, id := range f.Names {
			names = append(names, id.Name)
		}
	}
	return names
}

func collectFuncScope(recv *ast.FieldList, ft *ast.FuncType) []string {
	var scope []string
	scope = addVars(scope, collectFieldNames(recv)...)
	if ft != nil {
		scope = addVars(scope, collectFieldNames(ft.Params)...)
		scope = addVars(scope, collectFieldNames(ft.Results)...)
	}
	return scope
}

func extractDefinedNames(st ast.Stmt) []string {
	switch s := st.(type) {
	case *ast.AssignStmt:
		if s.Tok == token.DEFINE {
			var names []string
			for _, lhs := range s.Lhs {
				if id, ok := lhs.(*ast.Ident); ok {
					names = append(names, id.Name)
				}
			}
			return names
		}
	case *ast.DeclStmt:
		if gd, ok := s.Decl.(*ast.GenDecl); ok && gd.Tok == token.VAR {
			var names []string
			for _, spec := range gd.Specs {
				if vs, ok := spec.(*ast.ValueSpec); ok {
					for _, id := range vs.Names {
						names = append(names, id.Name)
					}
				}
			}
			return names
		}
	}
	return nil
}

// makeYieldStmt returns `lcdebug_rt.Yield()` — the per-loop-iteration abort /
// time-limit / event-loop-yield check that runs regardless of breakpoints.
func makeYieldStmt() ast.Stmt {
	return &ast.ExprStmt{
		X: &ast.CallExpr{
			Fun: &ast.SelectorExpr{
				X:   ast.NewIdent("lcdebug_rt"),
				Sel: ast.NewIdent("Yield"),
			},
		},
	}
}

func makeStepStmt(line int, fnName string, scope []string) ast.Stmt {
	// if lcdebug_rt.ShouldStop(line) {
	//     lcdebug_rt.Pause(line, "fnName", map[string]any{"x": x, ...})
	// }
	mapElts := make([]ast.Expr, 0, len(scope))
	for _, name := range scope {
		mapElts = append(mapElts, &ast.KeyValueExpr{
			Key:   &ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(name)},
			Value: ast.NewIdent(name),
		})
	}
	mapLit := &ast.CompositeLit{
		Type: &ast.MapType{
			Key:   ast.NewIdent("string"),
			Value: ast.NewIdent("any"),
		},
		Elts: mapElts,
	}
	lineLit := &ast.BasicLit{Kind: token.INT, Value: strconv.Itoa(line)}
	fnLit := &ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(fnName)}

	return &ast.IfStmt{
		Cond: &ast.CallExpr{
			Fun: &ast.SelectorExpr{
				X:   ast.NewIdent("lcdebug_rt"),
				Sel: ast.NewIdent("ShouldStop"),
			},
			Args: []ast.Expr{lineLit},
		},
		Body: &ast.BlockStmt{
			List: []ast.Stmt{
				&ast.ExprStmt{
					X: &ast.CallExpr{
						Fun: &ast.SelectorExpr{
							X:   ast.NewIdent("lcdebug_rt"),
							Sel: ast.NewIdent("Pause"),
						},
						Args: []ast.Expr{
							&ast.BasicLit{Kind: token.INT, Value: strconv.Itoa(line)},
							fnLit,
							mapLit,
						},
					},
				},
			},
		},
	}
}

func makePtrsMapLit(scope []string) *ast.CompositeLit {
	elts := make([]ast.Expr, 0, len(scope))
	for _, name := range scope {
		elts = append(elts, &ast.KeyValueExpr{
			Key:   &ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(name)},
			Value: &ast.UnaryExpr{Op: token.AND, X: ast.NewIdent(name)},
		})
	}
	return &ast.CompositeLit{
		Type: &ast.MapType{
			Key:   ast.NewIdent("string"),
			Value: ast.NewIdent("any"),
		},
		Elts: elts,
	}
}

func makePtrBindStmts(names []string) []ast.Stmt {
	out := make([]ast.Stmt, 0, len(names))
	for _, name := range names {
		if name == "" || name == "_" || strings.HasPrefix(name, "__dbg") {
			continue
		}
		out = append(out, &ast.AssignStmt{
			Lhs: []ast.Expr{
				&ast.IndexExpr{
					X:     ast.NewIdent("__dbg_ptrs"),
					Index: &ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(name)},
				},
			},
			Tok: token.ASSIGN,
			Rhs: []ast.Expr{&ast.UnaryExpr{Op: token.AND, X: ast.NewIdent(name)}},
		})
	}
	return out
}

func (a *astInstrumentor) instrumentFuncBody(body *ast.BlockStmt, scope []string, fnName string) *ast.BlockStmt {
	enterStmt := &ast.AssignStmt{
		Lhs: []ast.Expr{ast.NewIdent("__dbg_fid")},
		Tok: token.DEFINE,
		Rhs: []ast.Expr{
			&ast.CallExpr{
				Fun: &ast.SelectorExpr{
					X:   ast.NewIdent("lcdebug_rt"),
					Sel: ast.NewIdent("Enter"),
				},
				Args: []ast.Expr{&ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(fnName)}},
			},
		},
	}
	ptrsInitStmt := &ast.AssignStmt{
		Lhs: []ast.Expr{ast.NewIdent("__dbg_ptrs")},
		Tok: token.DEFINE,
		Rhs: []ast.Expr{makePtrsMapLit(scope)},
	}
	exitCall := &ast.ExprStmt{
		X: &ast.CallExpr{
			Fun: &ast.SelectorExpr{
				X:   ast.NewIdent("lcdebug_rt"),
				Sel: ast.NewIdent("Exit"),
			},
			Args: []ast.Expr{ast.NewIdent("__dbg_fid")},
		},
	}
	deferStmt := &ast.DeferStmt{
		Call: &ast.CallExpr{
			Fun: &ast.FuncLit{
				Type: &ast.FuncType{Params: &ast.FieldList{}},
				Body: &ast.BlockStmt{
					List: []ast.Stmt{
						&ast.IfStmt{
							Init: &ast.AssignStmt{
								Lhs: []ast.Expr{ast.NewIdent("__dbg_r")},
								Tok: token.DEFINE,
								Rhs: []ast.Expr{&ast.CallExpr{Fun: ast.NewIdent("recover")}},
							},
							Cond: &ast.BinaryExpr{
								X:  ast.NewIdent("__dbg_r"),
								Op: token.NEQ,
								Y:  ast.NewIdent("nil"),
							},
							Body: &ast.BlockStmt{
								List: []ast.Stmt{
									&ast.ExprStmt{
										X: &ast.CallExpr{
											Fun: &ast.SelectorExpr{
												X:   ast.NewIdent("lcdebug_rt"),
												Sel: ast.NewIdent("RecordCrash"),
											},
											Args: []ast.Expr{
												ast.NewIdent("__dbg_r"),
												&ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(fnName)},
												ast.NewIdent("__dbg_ptrs"),
											},
										},
									},
									exitCall,
									&ast.ExprStmt{
										X: &ast.CallExpr{
											Fun:  ast.NewIdent("panic"),
											Args: []ast.Expr{ast.NewIdent("__dbg_r")},
										},
									},
								},
							},
						},
						exitCall,
					},
				},
			},
		},
	}
	inner := a.instrumentStmtList(body.List, scope, fnName)
	out := make([]ast.Stmt, 0, len(inner)+4)
	out = append(out, enterStmt, ptrsInitStmt, deferStmt, makeYieldStmt())
	out = append(out, inner...)
	return &ast.BlockStmt{List: out}
}

func (a *astInstrumentor) instrumentFuncLitsInNode(node ast.Node, outerScope []string, parentFn string) {
	if node == nil {
		return
	}
	ast.Inspect(node, func(n ast.Node) bool {
		if fl, ok := n.(*ast.FuncLit); ok && fl.Body != nil {
			closureScope := addVars(outerScope, collectFuncScope(nil, fl.Type)...)
			fl.Body = a.instrumentFuncBody(fl.Body, closureScope, parentFn+"$func")
			return false
		}
		return true
	})
}

// rewriteMultiAssign rewrites `a, b = e1, e2` (plain assignment with equal LHS/RHS
// arity) into temporaries evaluated first, then a single tuple assignment. This
// works around a yaegi bug where RHS elements of a multi-assignment interact with
// LHS writes (e.g. `root.Left, root.Right = invertTree(root.Right), invertTree(root.Left)`
// corrupts the tree) and preserves the Go evaluation order: all index/pointer
// operands on the LHS and all RHS expressions are evaluated before any assignment.
//
// It returns nil when the statement does not need a rewrite. Define forms (`:=`)
// are left untouched: fresh locals are assigned after full RHS evaluation and
// behave correctly in the interpreter.
func (a *astInstrumentor) rewriteMultiAssign(st ast.Stmt) []ast.Stmt {
	s, ok := st.(*ast.AssignStmt)
	if !ok || s.Tok != token.ASSIGN || len(s.Lhs) < 2 || len(s.Rhs) != len(s.Lhs) {
		return nil
	}
	needs := false
	for _, lhs := range s.Lhs {
		if _, isIdent := lhs.(*ast.Ident); !isIdent {
			needs = true
			break
		}
	}
	if !needs {
		for _, rhs := range s.Rhs {
			if exprHasCallOrIndex(rhs) {
				needs = true
				break
			}
		}
	}
	if !needs {
		return nil
	}

	var out []ast.Stmt
	newLhs := make([]ast.Expr, len(s.Lhs))
	// Phase 1a: evaluate LHS index/pointer operands (left to right), so later
	// assignments cannot affect them.
	for i, lhs := range s.Lhs {
		newLhs[i] = a.snapshotLhsOperand(lhs, &out)
	}
	// Phase 1b: evaluate all RHS expressions into temporaries (left to right).
	newRhs := make([]ast.Expr, len(s.Rhs))
	for i, rhs := range s.Rhs {
		name := "__dbg_t" + strconv.Itoa(a.tmpCount)
		a.tmpCount++
		out = append(out, &ast.AssignStmt{
			Lhs: []ast.Expr{ast.NewIdent(name)},
			Tok: token.DEFINE,
			Rhs: []ast.Expr{rhs},
		})
		newRhs[i] = ast.NewIdent(name)
	}
	// Phase 2: carry out the assignments left to right.
	out = append(out, &ast.AssignStmt{
		Lhs: newLhs,
		Tok: token.ASSIGN,
		Rhs: newRhs,
	})
	return out
}

// snapshotLhsOperand hoists operand evaluation for index expressions and
// non-trivial selector/pointer bases into a temporary, returning the LHS
// expression rewritten to use it.
func (a *astInstrumentor) snapshotLhsOperand(lhs ast.Expr, out *[]ast.Stmt) ast.Expr {
	switch e := lhs.(type) {
	case *ast.IndexExpr:
		idx := a.snapshotLhsOperand(e.Index, out)
		if idx == e.Index {
			return e
		}
		return &ast.IndexExpr{X: e.X, Index: idx}
	case *ast.SelectorExpr:
		base := a.snapshotLhsOperand(e.X, out)
		if base == e.X {
			return e
		}
		return &ast.SelectorExpr{X: base, Sel: e.Sel}
	case *ast.ParenExpr:
		inner := a.snapshotLhsOperand(e.X, out)
		if inner == e.X {
			return e
		}
		return &ast.ParenExpr{X: inner}
	case *ast.StarExpr:
		base := a.snapshotLhsOperand(e.X, out)
		if base == e.X {
			return e
		}
		return &ast.StarExpr{X: base}
	}
	if exprHasCallOrIndex(lhs) {
		// Operand expression with side effects (e.g. arr[next()] = v): hoist it.
		name := "__dbg_i" + strconv.Itoa(a.tmpCount)
		a.tmpCount++
		*out = append(*out, &ast.AssignStmt{
			Lhs: []ast.Expr{ast.NewIdent(name)},
			Tok: token.DEFINE,
			Rhs: []ast.Expr{lhs},
		})
		return ast.NewIdent(name)
	}
	return lhs
}

// exprHasCallOrIndex reports whether e contains a call or index expression
// outside of function literals (whose bodies do not run during evaluation).
func exprHasCallOrIndex(e ast.Expr) bool {
	found := false
	ast.Inspect(e, func(n ast.Node) bool {
		if found {
			return false
		}
		switch n.(type) {
		case *ast.FuncLit:
			return false
		case *ast.CallExpr, *ast.IndexExpr, *ast.IndexListExpr:
			found = true
			return false
		}
		return true
	})
	return found
}

func (a *astInstrumentor) instrumentStmtList(stmts []ast.Stmt, scope []string, fnName string) []ast.Stmt {
	curScope := scope
	out := make([]ast.Stmt, 0, len(stmts)*2)

	for _, st := range stmts {
		line := a.userLine(st.Pos())

		switch s := st.(type) {
		case *ast.ForStmt:
			loopScope := curScope
			if s.Init != nil {
				loopScope = addVars(loopScope, extractDefinedNames(s.Init)...)
				a.instrumentFuncLitsInNode(s.Init, curScope, fnName)
			}
			a.instrumentFuncLitsInNode(s.Cond, loopScope, fnName)
			if s.Post != nil {
				a.instrumentFuncLitsInNode(s.Post, loopScope, fnName)
			}
			bodyStmts := a.instrumentStmtList(s.Body.List, loopScope, fnName)
			if len(loopScope) > len(curScope) {
				bodyStmts = append(makePtrBindStmts(loopScope[len(curScope):]), bodyStmts...)
			}
			if line > 0 {
				bodyStmts = append([]ast.Stmt{makeStepStmt(line, fnName, loopScope)}, bodyStmts...)
			}
			// Abort/yield check at the top of every iteration, even without
			// breakpoints, so quit and the time limit always make progress.
			s.Body = &ast.BlockStmt{List: append([]ast.Stmt{makeYieldStmt()}, bodyStmts...)}
			out = append(out, s)

		case *ast.RangeStmt:
			loopScope := curScope
			if s.Key != nil {
				if id, ok := s.Key.(*ast.Ident); ok {
					loopScope = addVars(loopScope, id.Name)
				}
			}
			if s.Value != nil {
				if id, ok := s.Value.(*ast.Ident); ok {
					loopScope = addVars(loopScope, id.Name)
				}
			}
			a.instrumentFuncLitsInNode(s.X, curScope, fnName)
			bodyStmts := a.instrumentStmtList(s.Body.List, loopScope, fnName)
			if len(loopScope) > len(curScope) {
				bodyStmts = append(makePtrBindStmts(loopScope[len(curScope):]), bodyStmts...)
			}
			if line > 0 {
				bodyStmts = append([]ast.Stmt{makeStepStmt(line, fnName, loopScope)}, bodyStmts...)
			}
			s.Body = &ast.BlockStmt{List: append([]ast.Stmt{makeYieldStmt()}, bodyStmts...)}
			out = append(out, s)

		case *ast.IfStmt:
			if line > 0 {
				out = append(out, makeStepStmt(line, fnName, curScope))
			}
			ifScope := curScope
			if s.Init != nil {
				ifScope = addVars(ifScope, extractDefinedNames(s.Init)...)
				a.instrumentFuncLitsInNode(s.Init, curScope, fnName)
			}
			a.instrumentFuncLitsInNode(s.Cond, ifScope, fnName)
			s.Body = &ast.BlockStmt{List: a.instrumentStmtList(s.Body.List, ifScope, fnName)}
			if s.Else != nil {
				switch eb := s.Else.(type) {
				case *ast.BlockStmt:
					s.Else = &ast.BlockStmt{List: a.instrumentStmtList(eb.List, ifScope, fnName)}
				case *ast.IfStmt:
					s.Else = &ast.BlockStmt{List: a.instrumentStmtList([]ast.Stmt{eb}, ifScope, fnName)}
				}
			}
			out = append(out, s)

		case *ast.SwitchStmt:
			if line > 0 {
				out = append(out, makeStepStmt(line, fnName, curScope))
			}
			swScope := curScope
			if s.Init != nil {
				swScope = addVars(swScope, extractDefinedNames(s.Init)...)
			}
			for _, c := range s.Body.List {
				if cc, ok := c.(*ast.CaseClause); ok {
					cc.Body = a.instrumentStmtList(cc.Body, swScope, fnName)
				}
			}
			out = append(out, s)

		case *ast.TypeSwitchStmt:
			if line > 0 {
				out = append(out, makeStepStmt(line, fnName, curScope))
			}
			swScope := curScope
			if s.Init != nil {
				swScope = addVars(swScope, extractDefinedNames(s.Init)...)
			}
			if s.Assign != nil {
				swScope = addVars(swScope, extractDefinedNames(s.Assign)...)
			}
			for _, c := range s.Body.List {
				if cc, ok := c.(*ast.CaseClause); ok {
					cc.Body = a.instrumentStmtList(cc.Body, swScope, fnName)
				}
			}
			out = append(out, s)

		case *ast.BlockStmt:
			s.List = a.instrumentStmtList(s.List, curScope, fnName)
			out = append(out, s)

		case *ast.LabeledStmt:
			inner := a.instrumentStmtList([]ast.Stmt{s.Stmt}, curScope, fnName)
			if len(inner) == 1 {
				s.Stmt = inner[0]
				out = append(out, s)
			} else {
				s.Stmt = &ast.BlockStmt{List: inner}
				out = append(out, s)
			}

		default:
			if line > 0 {
				out = append(out, makeStepStmt(line, fnName, curScope))
			}
			if group := a.rewriteMultiAssign(st); group != nil {
				for _, ns := range group {
					a.instrumentFuncLitsInNode(ns, curScope, fnName)
					out = append(out, ns)
				}
			} else {
				a.instrumentFuncLitsInNode(st, curScope, fnName)
				out = append(out, st)
			}
			prevLen := len(curScope)
			curScope = addVars(curScope, extractDefinedNames(st)...)
			if len(curScope) > prevLen {
				out = append(out, makePtrBindStmts(curScope[prevLen:])...)
			}
		}
	}
	return out
}
