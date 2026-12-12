// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors

package main

import (
	"bytes"
	"cmp"
	"container/heap"
	"container/list"
	"fmt"
	"math"
	"math/bits"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/traefik/yaegi/interp"
)

func capturedPrint(a ...any) (int, error) {
	s := fmt.Sprint(a...)
	if activeRT != nil {
		activeRT.writeStdout(s)
	}
	return len(s), nil
}

func capturedPrintf(format string, a ...any) (int, error) {
	s := fmt.Sprintf(format, a...)
	if activeRT != nil {
		activeRT.writeStdout(s)
	}
	return len(s), nil
}

func capturedPrintln(a ...any) (int, error) {
	s := fmt.Sprintln(a...)
	if activeRT != nil {
		activeRT.writeStdout(s)
	}
	return len(s), nil
}

// _sortInterfaceWrapper is an interface wrapper for sort.Interface, mirroring the
// shape yaegi's stdlib exports (fields prefixed W, first field IValue). It lets
// interpreted user types (e.g. custom Len/Less/Swap) satisfy the binary
// sort.Sort/Stable/Reverse parameters.
type _sortInterfaceWrapper struct {
	IValue interface{}
	WLen   func() int
	WLess  func(i, j int) bool
	WSwap  func(i, j int)
}

func (W _sortInterfaceWrapper) Len() int           { return W.WLen() }
func (W _sortInterfaceWrapper) Less(i, j int) bool { return W.WLess(i, j) }
func (W _sortInterfaceWrapper) Swap(i, j int)      { W.WSwap(i, j) }

// _heapInterfaceWrapper is an interface wrapper for container/heap.Interface.
type _heapInterfaceWrapper struct {
	IValue interface{}
	WLen   func() int
	WLess  func(i, j int) bool
	WPop   func() any
	WPush  func(x any)
	WSwap  func(i, j int)
}

func (W _heapInterfaceWrapper) Len() int           { return W.WLen() }
func (W _heapInterfaceWrapper) Less(i, j int) bool { return W.WLess(i, j) }
func (W _heapInterfaceWrapper) Pop() any           { return W.WPop() }
func (W _heapInterfaceWrapper) Push(x any)         { W.WPush(x) }
func (W _heapInterfaceWrapper) Swap(i, j int)      { W.WSwap(i, j) }

// buildCuratedSymbols returns a compact, LeetCode-focused Go stdlib + lcdebug/rt symbol map.
func buildCuratedSymbols() interp.Exports {
	return interp.Exports{
		"lcdebug/rt/rt": {
			"TreeNode":   reflect.ValueOf((*TreeNode)(nil)),
			"ListNode":   reflect.ValueOf((*ListNode)(nil)),
			"Enter":      reflect.ValueOf(rtEnter),
			"Exit":       reflect.ValueOf(rtExit),
			"ShouldStop": reflect.ValueOf(rtShouldStop),
			"Pause":      reflect.ValueOf(rtPause),
			"Yield":      reflect.ValueOf(rtYield),
		},
		"fmt/fmt": {
			"Print":    reflect.ValueOf(capturedPrint),
			"Printf":   reflect.ValueOf(capturedPrintf),
			"Println":  reflect.ValueOf(capturedPrintln),
			"Sprint":   reflect.ValueOf(fmt.Sprint),
			"Sprintf":  reflect.ValueOf(fmt.Sprintf),
			"Sprintln": reflect.ValueOf(fmt.Sprintln),
			"Errorf":   reflect.ValueOf(fmt.Errorf),
		},
		"sort/sort": {
			"Ints":          reflect.ValueOf(sort.Ints),
			"Strings":       reflect.ValueOf(sort.Strings),
			"Float64s":      reflect.ValueOf(sort.Float64s),
			"IntsAreSorted": reflect.ValueOf(sort.IntsAreSorted),
			"Slice":         reflect.ValueOf(sort.Slice),
			"SliceStable":   reflect.ValueOf(sort.SliceStable),
			"Search":        reflect.ValueOf(sort.Search),
			"SearchInts":    reflect.ValueOf(sort.SearchInts),
			"SearchStrings": reflect.ValueOf(sort.SearchStrings),
			"Sort":          reflect.ValueOf(sort.Sort),
			"Stable":        reflect.ValueOf(sort.Stable),
			"Reverse":       reflect.ValueOf(sort.Reverse),
			"IntSlice":      reflect.ValueOf((*sort.IntSlice)(nil)),
			"StringSlice":   reflect.ValueOf((*sort.StringSlice)(nil)),
			"Float64Slice":  reflect.ValueOf((*sort.Float64Slice)(nil)),
			"Interface":     reflect.ValueOf((*sort.Interface)(nil)),
			"_Interface":    reflect.ValueOf((*_sortInterfaceWrapper)(nil)),
		},
		"math/math": {
			"MaxInt":     reflect.ValueOf(math.MaxInt),
			"MinInt":     reflect.ValueOf(math.MinInt),
			"MaxInt32":   reflect.ValueOf(math.MaxInt32),
			"MinInt32":   reflect.ValueOf(math.MinInt32),
			"MaxInt64":   reflect.ValueOf(math.MaxInt64),
			"MinInt64":   reflect.ValueOf(math.MinInt64),
			"MaxUint32":  reflect.ValueOf(math.MaxUint32),
			"MaxFloat64": reflect.ValueOf(math.MaxFloat64),
			"Inf":        reflect.ValueOf(math.Inf),
			"NaN":        reflect.ValueOf(math.NaN),
			"IsNaN":      reflect.ValueOf(math.IsNaN),
			"IsInf":      reflect.ValueOf(math.IsInf),
			"Abs":        reflect.ValueOf(math.Abs),
			"Max":        reflect.ValueOf(math.Max),
			"Min":        reflect.ValueOf(math.Min),
			"Sqrt":       reflect.ValueOf(math.Sqrt),
			"Pow":        reflect.ValueOf(math.Pow),
			"Floor":      reflect.ValueOf(math.Floor),
			"Ceil":       reflect.ValueOf(math.Ceil),
			"Round":      reflect.ValueOf(math.Round),
			"Log":        reflect.ValueOf(math.Log),
			"Log2":       reflect.ValueOf(math.Log2),
			"Log10":      reflect.ValueOf(math.Log10),
			"Mod":        reflect.ValueOf(math.Mod),
		},
		"math/bits/bits": {
			"OnesCount":     reflect.ValueOf(bits.OnesCount),
			"OnesCount32":   reflect.ValueOf(bits.OnesCount32),
			"OnesCount64":   reflect.ValueOf(bits.OnesCount64),
			"Len":           reflect.ValueOf(bits.Len),
			"Len32":         reflect.ValueOf(bits.Len32),
			"Len64":         reflect.ValueOf(bits.Len64),
			"LeadingZeros":  reflect.ValueOf(bits.LeadingZeros),
			"TrailingZeros": reflect.ValueOf(bits.TrailingZeros),
			"Reverse":       reflect.ValueOf(bits.Reverse),
			"Reverse32":     reflect.ValueOf(bits.Reverse32),
			"RotateLeft":    reflect.ValueOf(bits.RotateLeft),
		},
		"strings/strings": {
			"Split":      reflect.ValueOf(strings.Split),
			"Fields":     reflect.ValueOf(strings.Fields),
			"Join":       reflect.ValueOf(strings.Join),
			"Contains":   reflect.ValueOf(strings.Contains),
			"HasPrefix":  reflect.ValueOf(strings.HasPrefix),
			"HasSuffix":  reflect.ValueOf(strings.HasSuffix),
			"Index":      reflect.ValueOf(strings.Index),
			"IndexByte":  reflect.ValueOf(strings.IndexByte),
			"LastIndex":  reflect.ValueOf(strings.LastIndex),
			"Count":      reflect.ValueOf(strings.Count),
			"Replace":    reflect.ValueOf(strings.Replace),
			"ReplaceAll": reflect.ValueOf(strings.ReplaceAll),
			"ToLower":    reflect.ValueOf(strings.ToLower),
			"ToUpper":    reflect.ValueOf(strings.ToUpper),
			"Trim":       reflect.ValueOf(strings.Trim),
			"TrimSpace":  reflect.ValueOf(strings.TrimSpace),
			"TrimLeft":   reflect.ValueOf(strings.TrimLeft),
			"TrimRight":  reflect.ValueOf(strings.TrimRight),
			"Repeat":     reflect.ValueOf(strings.Repeat),
			"Compare":    reflect.ValueOf(strings.Compare),
			"EqualFold":  reflect.ValueOf(strings.EqualFold),
			"Builder":    reflect.ValueOf((*strings.Builder)(nil)),
		},
		"strconv/strconv": {
			"Atoi":        reflect.ValueOf(strconv.Atoi),
			"Itoa":        reflect.ValueOf(strconv.Itoa),
			"ParseInt":    reflect.ValueOf(strconv.ParseInt),
			"FormatInt":   reflect.ValueOf(strconv.FormatInt),
			"ParseFloat":  reflect.ValueOf(strconv.ParseFloat),
			"FormatFloat": reflect.ValueOf(strconv.FormatFloat),
			"ParseBool":   reflect.ValueOf(strconv.ParseBool),
			"FormatBool":  reflect.ValueOf(strconv.FormatBool),
		},
		"bytes/bytes": {
			"Buffer":    reflect.ValueOf((*bytes.Buffer)(nil)),
			"Equal":     reflect.ValueOf(bytes.Equal),
			"Compare":   reflect.ValueOf(bytes.Compare),
			"Contains":  reflect.ValueOf(bytes.Contains),
			"Index":     reflect.ValueOf(bytes.Index),
			"Split":     reflect.ValueOf(bytes.Split),
			"Join":      reflect.ValueOf(bytes.Join),
			"Count":     reflect.ValueOf(bytes.Count),
			"Repeat":    reflect.ValueOf(bytes.Repeat),
			"ToLower":   reflect.ValueOf(bytes.ToLower),
			"ToUpper":   reflect.ValueOf(bytes.ToUpper),
			"TrimSpace": reflect.ValueOf(bytes.TrimSpace),
		},
		"unicode/unicode": {
			"IsDigit":  reflect.ValueOf(unicode.IsDigit),
			"IsLetter": reflect.ValueOf(unicode.IsLetter),
			"IsLower":  reflect.ValueOf(unicode.IsLower),
			"IsUpper":  reflect.ValueOf(unicode.IsUpper),
			"IsSpace":  reflect.ValueOf(unicode.IsSpace),
			"IsNumber": reflect.ValueOf(unicode.IsNumber),
			"ToLower":  reflect.ValueOf(unicode.ToLower),
			"ToUpper":  reflect.ValueOf(unicode.ToUpper),
		},
		"container/heap/heap": {
			"Init":       reflect.ValueOf(heap.Init),
			"Push":       reflect.ValueOf(heap.Push),
			"Pop":        reflect.ValueOf(heap.Pop),
			"Fix":        reflect.ValueOf(heap.Fix),
			"Remove":     reflect.ValueOf(heap.Remove),
			"Interface":  reflect.ValueOf((*heap.Interface)(nil)),
			"_Interface": reflect.ValueOf((*_heapInterfaceWrapper)(nil)),
		},
		"container/list/list": {
			"New":     reflect.ValueOf(list.New),
			"List":    reflect.ValueOf((*list.List)(nil)),
			"Element": reflect.ValueOf((*list.Element)(nil)),
		},
		"regexp/regexp": {
			"Compile":     reflect.ValueOf(regexp.Compile),
			"MustCompile": reflect.ValueOf(regexp.MustCompile),
			"MatchString": reflect.ValueOf(regexp.MatchString),
			"Regexp":      reflect.ValueOf((*regexp.Regexp)(nil)),
		},
		"cmp/cmp": {
			"Compare": reflect.ValueOf(cmp.Compare[int]),
		},
	}
}
