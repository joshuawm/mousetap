// SPDX-License-Identifier: GPL-2.0-or-later
// LeetCode ListNode definition (public in unnamed package for cross-ClassLoader access).
public class ListNode {
    public int val;
    public ListNode next;

    public ListNode() {}
    public ListNode(int val) { this.val = val; }
    public ListNode(int val, ListNode next) {
        this.val = val;
        this.next = next;
    }
}
