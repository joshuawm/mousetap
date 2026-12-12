package main

import (
	"encoding/json"
	"fmt"
	"go/token"
	"reflect"
	"strings"

	"github.com/traefik/yaegi/interp"
)

type designPlan struct {
	ClassName string
	Calls     []struct {
		Ctor    bool
		Method  string
		Returns string
		Args    []struct{ Type, Raw string }
	}
}

func goParamType(name string) (string, error) {
	if strings.HasSuffix(name, "[]") {
		item, err := goParamType(strings.TrimSuffix(name, "[]"))
		return "[]" + item, err
	}
	types := map[string]string{
		"integer": "int", "long": "int64", "double": "float64", "boolean": "bool",
		"string": "string", "character": "byte", "TreeNode": "*TreeNode", "ListNode": "*ListNode",
	}
	if result, ok := types[name]; ok {
		return result, nil
	}
	return "", fmt.Errorf("unsupported Go parameter type: %s", name)
}

func (plan *designPlan) prepare(inst *instrumentResult) (string, error) {
	if !token.IsIdentifier(plan.ClassName) || len(plan.Calls) == 0 || !plan.Calls[0].Ctor {
		return "", fmt.Errorf("invalid design constructor")
	}
	var driver strings.Builder
	fmt.Fprintf(&driver, "\nvar __lcObject %s\nfunc __lcStart() {}\n", plan.ClassName)
	seen := make(map[string]bool)
	for _, call := range plan.Calls {
		if !token.IsIdentifier(call.Method) {
			return "", fmt.Errorf("invalid method %q", call.Method)
		}
		if seen[call.Method] {
			continue
		}
		seen[call.Method] = true
		var params, args []string
		for index, arg := range call.Args {
			kind, err := goParamType(arg.Type)
			if err != nil {
				return "", err
			}
			name := fmt.Sprintf("arg%d", index)
			params = append(params, name+" "+kind)
			args = append(args, name)
		}
		name := strings.ToUpper(call.Method[:1]) + call.Method[1:]
		expr := "__lcObject." + name
		result := ""
		if call.Ctor {
			expr = "__lcObject = Constructor"
		} else if call.Returns != "void" {
			expr = "return " + expr
			result = "interface{}"
		}
		fmt.Fprintf(&driver, "func __lcCall%s(%s) %s { %s(%s) }\n", call.Method,
			strings.Join(params, ","), result, expr, strings.Join(args, ","))
	}
	inst.Code += driver.String()
	return "__lcStart", nil
}

func (plan *designPlan) execute(vm *interp.Interpreter) ([]any, error) {
	methods := make(map[string]reflect.Value)
	results := make([]any, len(plan.Calls))
	for index, call := range plan.Calls {
		method, found := methods[call.Method]
		if !found {
			var err error
			method, err = vm.Eval("__lcCall" + call.Method)
			if err != nil {
				return nil, err
			}
			methods[call.Method] = method
		}
		args := make([]reflect.Value, len(call.Args))
		for position, arg := range call.Args {
			decoder := json.NewDecoder(strings.NewReader(arg.Raw))
			decoder.UseNumber()
			var raw any
			if err := decoder.Decode(&raw); err != nil {
				return nil, err
			}
			value, err := deserializeParam(raw, arg.Type)
			if err != nil {
				return nil, err
			}
			args[position] = reflect.ValueOf(value)
		}
		values := method.Call(args)
		if len(values) > 0 {
			results[index] = serializeReturnValue(values[0].Interface(), call.Returns)
		}
	}
	return results, nil
}
