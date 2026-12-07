// SPDX-License-Identifier: GPL-2.0-or-later
package main

import "fmt"

func twoSum(nums []int, target int) []int {
	m := make(map[int]int)
	for i, v := range nums {
		comp := target - v
		if j, ok := m[comp]; ok {
			return []int{j, i}
		}
		m[v] = i
	}
	return nil
}

func main() {
	res := twoSum([]int{2, 7, 11, 15}, 9)
	fmt.Println(res)
}
