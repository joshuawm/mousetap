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
	"strings": "strings",
	"strconv": "strconv",
	"bytes":   "bytes",
	"unicode": "unicode",
	"heap":    "container/heap",
	"list":    "container/list",
	"regexp":  "regexp",
	"cmp":     "cmp",
}

type instrumentResult struct {
	Code          string
	UserLineCount int
	HasTreeNode   bool
	HasListNode   bool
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
		return nil, err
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
				if path, known := knownStdlibImports[id.Name]; known && !existingImports[path] {
					neededImports[path] = true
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
	for _, decl := range file.Decls {
		if fd, ok := decl.(*ast.FuncDecl); ok && fd.Body != nil {
			fnName := fd.Name.Name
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
		impSpecs = append(impSpecs, &ast.ImportSpec{
			Path: &ast.BasicLit{Kind: token.STRING, Value: strconv.Quote(path)},
		})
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

	return &instrumentResult{
		Code:          buf.String(),
		UserLineCount: userLineCount,
		HasTreeNode:   hasTreeNode,
		HasListNode:   hasListNode,
	}, nil
}

type astInstrumentor struct {
	fset          *token.FileSet
	lineOffset    int
	userLineCount int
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
	deferStmt := &ast.DeferStmt{
		Call: &ast.CallExpr{
			Fun: &ast.SelectorExpr{
				X:   ast.NewIdent("lcdebug_rt"),
				Sel: ast.NewIdent("Exit"),
			},
			Args: []ast.Expr{ast.NewIdent("__dbg_fid")},
		},
	}
	inner := a.instrumentStmtList(body.List, scope, fnName)
	out := make([]ast.Stmt, 0, len(inner)+2)
	out = append(out, enterStmt, deferStmt)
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
			a.instrumentFuncLitsInNode(s.Post, loopScope, fnName)
			bodyStmts := a.instrumentStmtList(s.Body.List, loopScope, fnName)
			if line > 0 {
				bodyStmts = append([]ast.Stmt{makeStepStmt(line, fnName, loopScope)}, bodyStmts...)
			}
			s.Body = &ast.BlockStmt{List: bodyStmts}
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
			if line > 0 {
				bodyStmts = append([]ast.Stmt{makeStepStmt(line, fnName, loopScope)}, bodyStmts...)
			}
			s.Body = &ast.BlockStmt{List: bodyStmts}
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
			a.instrumentFuncLitsInNode(st, curScope, fnName)
			out = append(out, st)
			curScope = addVars(curScope, extractDefinedNames(st)...)
		}
	}
	return out
}
