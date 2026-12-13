// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors

package main

import (
	"bytes"
	"cmp"
	"container/heap"
	"container/list"
	"container/ring"
	"fmt"
	"math"
	"math/big"
	"math/bits"
	"math/rand"
	"reflect"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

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

// Reflection-based helpers for Go 1.21+ generic slices/maps packages so Yaegi
// (which cannot import generic binary functions directly) supports common
// LeetCode calls like slices.Sort(nums), slices.Reverse(s), slices.SortFunc, etc.
func lcCompareValues(a, b reflect.Value) int {
	switch a.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		av, bv := a.Int(), b.Int()
		if av < bv {
			return -1
		}
		if av > bv {
			return 1
		}
		return 0
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		av, bv := a.Uint(), b.Uint()
		if av < bv {
			return -1
		}
		if av > bv {
			return 1
		}
		return 0
	case reflect.Float32, reflect.Float64:
		return cmp.Compare(a.Float(), b.Float())
	case reflect.String:
		return cmp.Compare(a.String(), b.String())
	default:
		panic(fmt.Sprintf("slices: unsupported element kind %s", a.Kind()))
	}
}

func lcSlicesSort(s any) {
	v := reflect.ValueOf(s)
	sort.Slice(s, func(i, j int) bool {
		return lcCompareValues(v.Index(i), v.Index(j)) < 0
	})
}

func lcSlicesSortFunc(s any, cmpFn any) {
	v := reflect.ValueOf(s)
	fn := reflect.ValueOf(cmpFn)
	sort.Slice(s, func(i, j int) bool {
		out := fn.Call([]reflect.Value{v.Index(i), v.Index(j)})
		return out[0].Int() < 0
	})
}

func lcSlicesReverse(s any) {
	v := reflect.ValueOf(s)
	n := v.Len()
	tmp := reflect.New(v.Type().Elem()).Elem()
	for i, j := 0, n-1; i < j; i, j = i+1, j-1 {
		tmp.Set(v.Index(i))
		v.Index(i).Set(v.Index(j))
		v.Index(j).Set(tmp)
	}
}

func lcSlicesIsSorted(s any) bool {
	v := reflect.ValueOf(s)
	for i := 1; i < v.Len(); i++ {
		if lcCompareValues(v.Index(i-1), v.Index(i)) > 0 {
			return false
		}
	}
	return true
}

func lcSlicesEqual(a, b any) bool {
	va, vb := reflect.ValueOf(a), reflect.ValueOf(b)
	if va.Len() != vb.Len() {
		return false
	}
	for i := 0; i < va.Len(); i++ {
		if !reflect.DeepEqual(va.Index(i).Interface(), vb.Index(i).Interface()) {
			return false
		}
	}
	return true
}

func lcSlicesIndex(s any, target any) int {
	v := reflect.ValueOf(s)
	for i := 0; i < v.Len(); i++ {
		if reflect.DeepEqual(v.Index(i).Interface(), target) {
			return i
		}
	}
	return -1
}

func lcSlicesContains(s any, target any) bool {
	return lcSlicesIndex(s, target) >= 0
}

func lcSlicesBinarySearch(s any, target any) (int, bool) {
	v := reflect.ValueOf(s)
	tv := reflect.ValueOf(target)
	n := v.Len()
	idx := sort.Search(n, func(i int) bool {
		return lcCompareValues(v.Index(i), tv) >= 0
	})
	return idx, idx < n && lcCompareValues(v.Index(idx), tv) == 0
}

func lcMapsEqual(a, b any) bool {
	return reflect.DeepEqual(a, b)
}

func lcMapsCopy(dst, src any) {
	vd, vs := reflect.ValueOf(dst), reflect.ValueOf(src)
	iter := vs.MapRange()
	for iter.Next() {
		vd.SetMapIndex(iter.Key(), iter.Value())
	}
}

// buildCuratedSymbols returns a compact, LeetCode-focused Go stdlib + lcdebug/rt symbol map.
func buildCuratedSymbols() interp.Exports {
	return interp.Exports{
		"lcdebug/rt/rt": {
			"TreeNode":   reflect.ValueOf((*TreeNode)(nil)),
			"ListNode":   reflect.ValueOf((*ListNode)(nil)),
			"Enter":      reflect.ValueOf(rtEnter),
			"Exit":       reflect.ValueOf(rtExit),
			"ShouldStop":  reflect.ValueOf(rtShouldStop),
			"Pause":       reflect.ValueOf(rtPause),
			"Yield":       reflect.ValueOf(rtYield),
			"RecordCrash": reflect.ValueOf(rtRecordCrash),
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
			"SearchInts":     reflect.ValueOf(sort.SearchInts),
			"SearchStrings":  reflect.ValueOf(sort.SearchStrings),
			"SearchFloat64s": reflect.ValueOf(sort.SearchFloat64s),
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
			"MaxUint64":  reflect.ValueOf(uint64(math.MaxUint64)),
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
			"Exp":        reflect.ValueOf(math.Exp),
			"Floor":      reflect.ValueOf(math.Floor),
			"Ceil":       reflect.ValueOf(math.Ceil),
			"Round":      reflect.ValueOf(math.Round),
			"Trunc":      reflect.ValueOf(math.Trunc),
			"Log":        reflect.ValueOf(math.Log),
			"Log2":       reflect.ValueOf(math.Log2),
			"Log10":      reflect.ValueOf(math.Log10),
			"Mod":        reflect.ValueOf(math.Mod),
			"Sin":        reflect.ValueOf(math.Sin),
			"Cos":        reflect.ValueOf(math.Cos),
			"Atan2":      reflect.ValueOf(math.Atan2),
			"Hypot":      reflect.ValueOf(math.Hypot),
			"Pi":         reflect.ValueOf(math.Pi),
		},
		"math/bits/bits": {
			"OnesCount":     reflect.ValueOf(bits.OnesCount),
			"OnesCount32":   reflect.ValueOf(bits.OnesCount32),
			"OnesCount64":   reflect.ValueOf(bits.OnesCount64),
			"Len":           reflect.ValueOf(bits.Len),
			"Len32":         reflect.ValueOf(bits.Len32),
			"Len64":         reflect.ValueOf(bits.Len64),
			"LeadingZeros":    reflect.ValueOf(bits.LeadingZeros),
			"LeadingZeros32":  reflect.ValueOf(bits.LeadingZeros32),
			"LeadingZeros64":  reflect.ValueOf(bits.LeadingZeros64),
			"TrailingZeros":   reflect.ValueOf(bits.TrailingZeros),
			"TrailingZeros32": reflect.ValueOf(bits.TrailingZeros32),
			"TrailingZeros64": reflect.ValueOf(bits.TrailingZeros64),
			"Reverse":         reflect.ValueOf(bits.Reverse),
			"Reverse32":       reflect.ValueOf(bits.Reverse32),
			"Reverse64":       reflect.ValueOf(bits.Reverse64),
			"RotateLeft":      reflect.ValueOf(bits.RotateLeft),
			"RotateLeft32":    reflect.ValueOf(bits.RotateLeft32),
			"RotateLeft64":    reflect.ValueOf(bits.RotateLeft64),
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
			"TrimLeft":      reflect.ValueOf(strings.TrimLeft),
			"TrimRight":     reflect.ValueOf(strings.TrimRight),
			"TrimPrefix":    reflect.ValueOf(strings.TrimPrefix),
			"TrimSuffix":    reflect.ValueOf(strings.TrimSuffix),
			"Cut":           reflect.ValueOf(strings.Cut),
			"IndexAny":      reflect.ValueOf(strings.IndexAny),
			"LastIndexByte": reflect.ValueOf(strings.LastIndexByte),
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
			"ToUpper":    reflect.ValueOf(bytes.ToUpper),
			"TrimSpace":  reflect.ValueOf(bytes.TrimSpace),
			"HasPrefix":  reflect.ValueOf(bytes.HasPrefix),
			"HasSuffix":  reflect.ValueOf(bytes.HasSuffix),
			"TrimPrefix": reflect.ValueOf(bytes.TrimPrefix),
			"TrimSuffix": reflect.ValueOf(bytes.TrimSuffix),
			"IndexByte":  reflect.ValueOf(bytes.IndexByte),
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
		"lcdebug/lcslices/lcslices": {
			"Sort":         reflect.ValueOf(lcSlicesSort),
			"SortFunc":     reflect.ValueOf(lcSlicesSortFunc),
			"Reverse":      reflect.ValueOf(lcSlicesReverse),
			"IsSorted":     reflect.ValueOf(lcSlicesIsSorted),
			"Equal":        reflect.ValueOf(lcSlicesEqual),
			"Index":        reflect.ValueOf(lcSlicesIndex),
			"Contains":     reflect.ValueOf(lcSlicesContains),
			"BinarySearch": reflect.ValueOf(lcSlicesBinarySearch),
			"Max":          reflect.ValueOf(slices.Max[[]int]),
			"Min":          reflect.ValueOf(slices.Min[[]int]),
		},
		"lcdebug/lcmaps/lcmaps": {
			"Equal": reflect.ValueOf(lcMapsEqual),
			"Copy":  reflect.ValueOf(lcMapsCopy),
		},
		"math/big/big": {
			"NewInt":   reflect.ValueOf(big.NewInt),
			"NewFloat": reflect.ValueOf(big.NewFloat),
			"NewRat":   reflect.ValueOf(big.NewRat),
			"Int":      reflect.ValueOf((*big.Int)(nil)),
			"Float":    reflect.ValueOf((*big.Float)(nil)),
			"Rat":      reflect.ValueOf((*big.Rat)(nil)),
		},
		"math/rand/rand": {
			"Int":       reflect.ValueOf(rand.Int),
			"Intn":      reflect.ValueOf(rand.Intn),
			"Int63":     reflect.ValueOf(rand.Int63),
			"Int63n":    reflect.ValueOf(rand.Int63n),
			"Float64":   reflect.ValueOf(rand.Float64),
			"Perm":      reflect.ValueOf(rand.Perm),
			"Shuffle":   reflect.ValueOf(rand.Shuffle),
			"New":       reflect.ValueOf(rand.New),
			"NewSource": reflect.ValueOf(rand.NewSource),
			"Rand":      reflect.ValueOf((*rand.Rand)(nil)),
		},
		"unicode/utf8/utf8": {
			"RuneCountInString":  reflect.ValueOf(utf8.RuneCountInString),
			"RuneCount":          reflect.ValueOf(utf8.RuneCount),
			"DecodeRuneInString": reflect.ValueOf(utf8.DecodeRuneInString),
			"DecodeRune":         reflect.ValueOf(utf8.DecodeRune),
			"EncodeRune":         reflect.ValueOf(utf8.EncodeRune),
			"RuneLen":            reflect.ValueOf(utf8.RuneLen),
			"ValidString":        reflect.ValueOf(utf8.ValidString),
			"Valid":              reflect.ValueOf(utf8.Valid),
			"RuneError":          reflect.ValueOf(utf8.RuneError),
			"MaxRune":            reflect.ValueOf(utf8.MaxRune),
		},
		"container/ring/ring": {
			"New":  reflect.ValueOf(ring.New),
			"Ring": reflect.ValueOf((*ring.Ring)(nil)),
		},
	}
}
