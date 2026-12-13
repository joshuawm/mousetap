# SPDX-License-Identifier: Apache-2.0
# Lightweight pure-Ruby implementation of the `algorithms` gem's Containers
# module (matching LeetCode's Ruby preinstalled library without RubyGems).

module Containers
  class Heap
    include Enumerable

    def initialize(ary = [], &block)
      @cmp = block || lambda { |x, y| (x <=> y) == -1 }
      @data = []
      ary.each { |el| push(el) } if ary && !ary.empty?
    end

    def size
      @data.length
    end
    alias length size

    def empty?
      @data.empty?
    end

    def clear
      @data.clear
    end

    def next
      @data.empty? ? nil : @data[0][1]
    end
    alias peek next

    def push(key, value = key)
      @data << [key, value]
      sift_up(@data.length - 1)
      value
    end
    alias << push

    def pop
      return nil if @data.empty?
      top = @data[0][1]
      last = @data.pop
      unless @data.empty?
        @data[0] = last
        sift_down(0)
      end
      top
    end
    alias next! pop

    def has_key?(key)
      @data.any? { |k, _| k == key }
    end

    def delete(key)
      idx = @data.index { |k, _| k == key }
      return nil unless idx
      val = @data[idx][1]
      last = @data.pop
      if idx < @data.length
        @data[idx] = last
        sift_up(idx)
        sift_down(idx)
      end
      val
    end

    def change_key(key, new_key)
      idx = @data.index { |k, _| k == key }
      return nil unless idx
      val = @data[idx][1]
      @data[idx] = [new_key, val]
      sift_up(idx)
      sift_down(idx)
      val
    end

    def each(&block)
      return enum_for(:each) unless block_given?
      @data.each { |_, v| yield v }
    end

    private

    def better?(i, j)
      @cmp.call(@data[i][0], @data[j][0])
    end

    def sift_up(idx)
      while idx > 0
        parent = (idx - 1) >> 1
        break unless better?(idx, parent)
        @data[idx], @data[parent] = @data[parent], @data[idx]
        idx = parent
      end
    end

    def sift_down(idx)
      n = @data.length
      loop do
        best = idx
        left = (idx << 1) + 1
        right = left + 1
        best = left if left < n && better?(left, best)
        best = right if right < n && better?(right, best)
        break if best == idx
        @data[idx], @data[best] = @data[best], @data[idx]
        idx = best
      end
    end
  end

  class MinHeap < Heap
    def initialize(ary = [])
      super(ary) { |x, y| (x <=> y) == -1 }
    end
    alias min next
    alias min! pop
  end

  class MaxHeap < Heap
    def initialize(ary = [])
      super(ary) { |x, y| (x <=> y) == 1 }
    end
    alias max next
    alias max! pop
  end

  class PriorityQueue
    def initialize(&block)
      cmp = block || lambda { |x, y| (x <=> y) == 1 }
      @heap = Heap.new([], &cmp)
    end

    def push(object, priority)
      @heap.push(priority, object)
    end

    def pop
      @heap.pop
    end
    alias next! pop

    def next
      @heap.next
    end

    def has_priority?(priority)
      @heap.has_key?(priority)
    end

    def delete(priority)
      @heap.delete(priority)
    end

    def change_priority(object, priority)
      @heap.push(priority, object)
    end

    def size
      @heap.size
    end
    alias length size

    def empty?
      @heap.empty?
    end

    def clear
      @heap.clear
    end
  end

  class Queue
    include Enumerable
    def initialize(ary = [])
      @data = ary ? ary.dup : []
    end
    def push(obj); @data.push(obj); self; end
    alias << push
    def pop; @data.shift; end
    def next; @data.first; end
    def size; @data.length; end
    alias length size
    def empty?; @data.empty?; end
    def clear; @data.clear; end
    def each(&block); @data.each(&block); end
  end

  class Deque
    include Enumerable
    def initialize(ary = [])
      @data = ary ? ary.dup : []
    end
    def push_front(obj); @data.unshift(obj); self; end
    def push_back(obj); @data.push(obj); self; end
    def pop_front; @data.shift; end
    def pop_back; @data.pop; end
    def front; @data.first; end
    def back; @data.last; end
    def size; @data.length; end
    alias length size
    def empty?; @data.empty?; end
    def clear; @data.clear; end
    def each(&block); @data.each(&block); end
  end

  class Stack
    include Enumerable
    def initialize(ary = [])
      @data = ary ? ary.dup : []
    end
    def push(obj); @data.push(obj); self; end
    alias << push
    def pop; @data.pop; end
    def next; @data.last; end
    def size; @data.length; end
    alias length size
    def empty?; @data.empty?; end
    def clear; @data.clear; end
    def each(&block); @data.reverse_each(&block); end
  end
end
