// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors

package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"reflect"
	"strconv"
	"strings"
)

// evalGoExpr evaluates a Go expression string against the paused frame's locals.
func evalGoExpr(exprStr string, locals map[string]any) (any, error) {
	trimmed := strings.TrimSpace(exprStr)
	if trimmed == "" {
		return nil, fmt.Errorf("empty expression")
	}
	// Fast path: direct identifier lookup.
	if v, ok := locals[trimmed]; ok {
		return v, nil
	}
	expr, err := parser.ParseExpr(trimmed)
	if err != nil {
		return nil, fmt.Errorf("parse error: %v", err)
	}
	return evalASTExpr(expr, locals)
}

func evalASTExpr(node ast.Expr, locals map[string]any) (any, error) {
	switch e := node.(type) {
	case *ast.ParenExpr:
		return evalASTExpr(e.X, locals)

	case *ast.Ident:
		switch e.Name {
		case "true":
			return true, nil
		case "false":
			return false, nil
		case "nil":
			return nil, nil
		}
		if v, ok := locals[e.Name]; ok {
			return v, nil
		}
		return nil, fmt.Errorf("undefined: %s", e.Name)

	case *ast.BasicLit:
		switch e.Kind {
		case token.INT:
			n, err := strconv.ParseInt(e.Value, 0, 64)
			if err != nil {
				return nil, err
			}
			return int(n), nil
		case token.FLOAT:
			return strconv.ParseFloat(e.Value, 64)
		case token.STRING:
			return strconv.Unquote(e.Value)
		case token.CHAR:
			s, err := strconv.Unquote(e.Value)
			if err != nil {
				return nil, err
			}
			runes := []rune(s)
			if len(runes) > 0 {
				return int(runes[0]), nil
			}
			return 0, nil
		}
		return nil, fmt.Errorf("unsupported literal: %s", e.Value)

	case *ast.UnaryExpr:
		val, err := evalASTExpr(e.X, locals)
		if err != nil {
			return nil, err
		}
		switch e.Op {
		case token.SUB:
			if f, isF := asFloat(val); isF {
				return -f, nil
			}
			if n, ok := asInt64(val); ok {
				return int(-n), nil
			}
			return nil, fmt.Errorf("cannot negate %T", val)
		case token.ADD:
			return val, nil
		case token.NOT:
			b, ok := val.(bool)
			if !ok {
				return nil, fmt.Errorf("cannot apply ! to %T", val)
			}
			return !b, nil
		case token.XOR:
			if n, ok := asInt64(val); ok {
				return int(^n), nil
			}
			return nil, fmt.Errorf("cannot apply ^ to %T", val)
		case token.MUL:
			if val == nil {
				return nil, fmt.Errorf("nil pointer dereference")
			}
			rv := reflect.ValueOf(val)
			if rv.Kind() == reflect.Pointer {
				if rv.IsNil() {
					return nil, fmt.Errorf("nil pointer dereference")
				}
				return rv.Elem().Interface(), nil
			}
			return nil, fmt.Errorf("cannot dereference %T", val)
		}
		return nil, fmt.Errorf("unsupported unary op: %s", e.Op)

	case *ast.BinaryExpr:
		if e.Op == token.LAND {
			lv, err := evalASTExpr(e.X, locals)
			if err != nil {
				return nil, err
			}
			lb, ok := lv.(bool)
			if !ok {
				return nil, fmt.Errorf("non-bool operand to &&")
			}
			if !lb {
				return false, nil
			}
			rv, err := evalASTExpr(e.Y, locals)
			if err != nil {
				return nil, err
			}
			rb, ok := rv.(bool)
			if !ok {
				return nil, fmt.Errorf("non-bool operand to &&")
			}
			return rb, nil
		}
		if e.Op == token.LOR {
			lv, err := evalASTExpr(e.X, locals)
			if err != nil {
				return nil, err
			}
			lb, ok := lv.(bool)
			if !ok {
				return nil, fmt.Errorf("non-bool operand to ||")
			}
			if lb {
				return true, nil
			}
			rv, err := evalASTExpr(e.Y, locals)
			if err != nil {
				return nil, err
			}
			rb, ok := rv.(bool)
			if !ok {
				return nil, fmt.Errorf("non-bool operand to ||")
			}
			return rb, nil
		}
		lv, err := evalASTExpr(e.X, locals)
		if err != nil {
			return nil, err
		}
		rv, err := evalASTExpr(e.Y, locals)
		if err != nil {
			return nil, err
		}
		return evalBinaryOp(e.Op, lv, rv)

	case *ast.SelectorExpr:
		base, err := evalASTExpr(e.X, locals)
		if err != nil {
			return nil, err
		}
		if base == nil {
			return nil, fmt.Errorf("nil pointer dereference accessing .%s", e.Sel.Name)
		}
		rv := reflect.ValueOf(base)
		if rv.Kind() == reflect.Pointer {
			if rv.IsNil() {
				return nil, fmt.Errorf("nil pointer dereference accessing .%s", e.Sel.Name)
			}
			rv = rv.Elem()
		}
		if rv.Kind() != reflect.Struct {
			return nil, fmt.Errorf("cannot access field .%s on %T", e.Sel.Name, base)
		}
		f := rv.FieldByName(e.Sel.Name)
		if !f.IsValid() {
			return nil, fmt.Errorf("no field %s on %T", e.Sel.Name, base)
		}
		return f.Interface(), nil

	case *ast.IndexExpr:
		base, err := evalASTExpr(e.X, locals)
		if err != nil {
			return nil, err
		}
		idx, err := evalASTExpr(e.Index, locals)
		if err != nil {
			return nil, err
		}
		if base == nil {
			return nil, fmt.Errorf("cannot index nil")
		}
		rv := reflect.ValueOf(base)
		switch rv.Kind() {
		case reflect.Slice, reflect.Array, reflect.String:
			n, ok := asInt64(idx)
			if !ok {
				return nil, fmt.Errorf("non-integer index: %v", idx)
			}
			i := int(n)
			if i < 0 || i >= rv.Len() {
				return nil, fmt.Errorf("index out of range [%d] with length %d", i, rv.Len())
			}
			if rv.Kind() == reflect.String {
				return int(rv.Index(i).Uint()), nil
			}
			return rv.Index(i).Interface(), nil
		case reflect.Map:
			kt := rv.Type().Key()
			kv, err := convertKey(idx, kt)
			if err != nil {
				return nil, err
			}
			res := rv.MapIndex(kv)
			if !res.IsValid() {
				return reflect.Zero(rv.Type().Elem()).Interface(), nil
			}
			return res.Interface(), nil
		default:
			return nil, fmt.Errorf("cannot index %T", base)
		}

	case *ast.SliceExpr:
		base, err := evalASTExpr(e.X, locals)
		if err != nil {
			return nil, err
		}
		rv := reflect.ValueOf(base)
		if rv.Kind() != reflect.Slice && rv.Kind() != reflect.Array && rv.Kind() != reflect.String {
			return nil, fmt.Errorf("cannot slice %T", base)
		}
		lo := 0
		hi := rv.Len()
		if e.Low != nil {
			v, err := evalASTExpr(e.Low, locals)
			if err != nil {
				return nil, err
			}
			n, ok := asInt64(v)
			if !ok {
				return nil, fmt.Errorf("non-integer slice low")
			}
			lo = int(n)
		}
		if e.High != nil {
			v, err := evalASTExpr(e.High, locals)
			if err != nil {
				return nil, err
			}
			n, ok := asInt64(v)
			if !ok {
				return nil, fmt.Errorf("non-integer slice high")
			}
			hi = int(n)
		}
		if lo < 0 || hi > rv.Len() || lo > hi {
			return nil, fmt.Errorf("slice bounds out of range [%d:%d]", lo, hi)
		}
		return rv.Slice(lo, hi).Interface(), nil

	case *ast.CallExpr:
		ident, ok := e.Fun.(*ast.Ident)
		if !ok {
			return nil, fmt.Errorf("unsupported function call in eval")
		}
		args := make([]any, len(e.Args))
		for i, a := range e.Args {
			v, err := evalASTExpr(a, locals)
			if err != nil {
				return nil, err
			}
			args[i] = v
		}
		switch ident.Name {
		case "len":
			if len(args) != 1 {
				return nil, fmt.Errorf("len() takes 1 argument")
			}
			if args[0] == nil {
				return 0, nil
			}
			rv := reflect.ValueOf(args[0])
			switch rv.Kind() {
			case reflect.Slice, reflect.Array, reflect.Map, reflect.String, reflect.Chan:
				return rv.Len(), nil
			}
			return nil, fmt.Errorf("invalid argument to len: %T", args[0])
		case "cap":
			if len(args) != 1 {
				return nil, fmt.Errorf("cap() takes 1 argument")
			}
			rv := reflect.ValueOf(args[0])
			return rv.Cap(), nil
		case "int":
			if len(args) != 1 {
				return nil, fmt.Errorf("int() takes 1 argument")
			}
			if n, ok := asInt64(args[0]); ok {
				return int(n), nil
			}
			if f, ok := asFloat(args[0]); ok {
				return int(f), nil
			}
			return nil, fmt.Errorf("cannot convert %T to int", args[0])
		case "float64":
			if len(args) != 1 {
				return nil, fmt.Errorf("float64() takes 1 argument")
			}
			if f, ok := asFloat(args[0]); ok {
				return f, nil
			}
			if n, ok := asInt64(args[0]); ok {
				return float64(n), nil
			}
			return nil, fmt.Errorf("cannot convert %T to float64", args[0])
		case "string":
			if len(args) != 1 {
				return nil, fmt.Errorf("string() takes 1 argument")
			}
			if bs, ok := args[0].([]byte); ok {
				return string(bs), nil
			}
			if n, ok := asInt64(args[0]); ok {
				return string(rune(n)), nil
			}
			return fmt.Sprintf("%v", args[0]), nil
		default:
			return nil, fmt.Errorf("unsupported call: %s()", ident.Name)
		}

	default:
		return nil, fmt.Errorf("unsupported expression: %T", node)
	}
}

func asInt64(v any) (int64, bool) {
	switch x := v.(type) {
	case int:
		return int64(x), true
	case int8:
		return int64(x), true
	case int16:
		return int64(x), true
	case int32:
		return int64(x), true
	case int64:
		return x, true
	case uint:
		return int64(x), true
	case uint8:
		return int64(x), true
	case uint16:
		return int64(x), true
	case uint32:
		return int64(x), true
	case uint64:
		return int64(x), true
	}
	return 0, false
}

func asFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float32:
		return float64(x), true
	case float64:
		return x, true
	}
	return 0, false
}

func convertKey(idx any, kt reflect.Type) (reflect.Value, error) {
	if idx == nil {
		return reflect.Zero(kt), nil
	}
	rv := reflect.ValueOf(idx)
	if rv.Type().AssignableTo(kt) {
		return rv, nil
	}
	if rv.Type().ConvertibleTo(kt) {
		return rv.Convert(kt), nil
	}
	return reflect.Value{}, fmt.Errorf("cannot use %T as map key %v", idx, kt)
}

func isNilVal(v any) bool {
	if v == nil {
		return true
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Pointer, reflect.Slice, reflect.Map, reflect.Interface, reflect.Func, reflect.Chan:
		return rv.IsNil()
	}
	return false
}

func evalBinaryOp(op token.Token, lv, rv any) (any, error) {
	if op == token.EQL {
		if isNilVal(lv) && isNilVal(rv) {
			return true, nil
		}
		if isNilVal(lv) || isNilVal(rv) {
			return false, nil
		}
		return reflect.DeepEqual(lv, rv), nil
	}
	if op == token.NEQ {
		eq, err := evalBinaryOp(token.EQL, lv, rv)
		if err != nil {
			return nil, err
		}
		return !eq.(bool), nil
	}

	// String concatenation / comparison
	ls, lok := lv.(string)
	rs, rok := rv.(string)
	if lok && rok {
		switch op {
		case token.ADD:
			return ls + rs, nil
		case token.LSS:
			return ls < rs, nil
		case token.LEQ:
			return ls <= rs, nil
		case token.GTR:
			return ls > rs, nil
		case token.GEQ:
			return ls >= rs, nil
		}
	}

	// Float math if either is float
	lf, lIsF := asFloat(lv)
	rf, rIsF := asFloat(rv)
	li, lIsI := asInt64(lv)
	ri, rIsI := asInt64(rv)

	if lIsF || rIsF {
		if !lIsF && lIsI {
			lf = float64(li)
			lIsF = true
		}
		if !rIsF && rIsI {
			rf = float64(ri)
			rIsF = true
		}
		if lIsF && rIsF {
			switch op {
			case token.ADD:
				return lf + rf, nil
			case token.SUB:
				return lf - rf, nil
			case token.MUL:
				return lf * rf, nil
			case token.QUO:
				if rf == 0 {
					return nil, fmt.Errorf("division by zero")
				}
				return lf / rf, nil
			case token.LSS:
				return lf < rf, nil
			case token.LEQ:
				return lf <= rf, nil
			case token.GTR:
				return lf > rf, nil
			case token.GEQ:
				return lf >= rf, nil
			}
		}
	}

	if lIsI && rIsI {
		switch op {
		case token.ADD:
			return int(li + ri), nil
		case token.SUB:
			return int(li - ri), nil
		case token.MUL:
			return int(li * ri), nil
		case token.QUO:
			if ri == 0 {
				return nil, fmt.Errorf("division by zero")
			}
			return int(li / ri), nil
		case token.REM:
			if ri == 0 {
				return nil, fmt.Errorf("division by zero")
			}
			return int(li % ri), nil
		case token.LSS:
			return li < ri, nil
		case token.LEQ:
			return li <= ri, nil
		case token.GTR:
			return li > ri, nil
		case token.GEQ:
			return li >= ri, nil
		case token.AND:
			return int(li & ri), nil
		case token.OR:
			return int(li | ri), nil
		case token.XOR:
			return int(li ^ ri), nil
		case token.SHL:
			return int(li << uint(ri)), nil
		case token.SHR:
			return int(li >> uint(ri)), nil
		}
	}

	return nil, fmt.Errorf("unsupported binary op %s on %T and %T", op, lv, rv)
}
