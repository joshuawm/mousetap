// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 Mousetap contributors

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Debug, PartialEq, Eq)]
pub struct TreeNode {
    pub val: i32,
    pub left: Option<Rc<RefCell<TreeNode>>>,
    pub right: Option<Rc<RefCell<TreeNode>>>,
}

impl TreeNode {
    #[inline]
    pub fn new(val: i32) -> Self {
        TreeNode {
            val,
            left: None,
            right: None,
        }
    }
}

struct Solution;

impl Solution {
    pub fn two_sum(nums: Vec<i32>, target: i32) -> Vec<i32> {
        let mut map: HashMap<i32, i32> = HashMap::new();
        for (i, &num) in nums.iter().enumerate() {
            let complement = target - num;
            if let Some(&j) = map.get(&complement) {
                return vec![j, i as i32];
            }
            map.insert(num, i as i32);
        }
        vec![]
    }

    pub fn tree_sum(root: Option<Rc<RefCell<TreeNode>>>) -> i32 {
        match root {
            None => 0,
            Some(node) => {
                let n = node.borrow();
                let v = n.val;
                v + Self::tree_sum(n.left.clone()) + Self::tree_sum(n.right.clone())
            }
        }
    }
}

fn main() {
    let nums = vec![2, 7, 11, 15];
    let target = 9;
    let ans = Solution::two_sum(nums, target);
    println!("two_sum={:?}", ans);

    let mut root = TreeNode::new(1);
    root.left = Some(Rc::new(RefCell::new(TreeNode::new(2))));
    root.right = Some(Rc::new(RefCell::new(TreeNode::new(3))));
    let root_opt = Some(Rc::new(RefCell::new(root)));
    let total = Solution::tree_sum(root_opt);
    println!("tree_sum={}", total);
}
