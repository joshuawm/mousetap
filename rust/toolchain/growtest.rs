use std::collections::HashMap;

fn main() {
    // Vec growth to 1e5
    let mut v: Vec<usize> = Vec::new();
    for i in 0..100_000usize {
        v.push(i);
    }
    println!("vec len={} last={} sum={}", v.len(), v[99_999], v.iter().sum::<usize>());

    // Strings with format!
    let mut s = String::new();
    for i in 0..1000 {
        s.push_str(&format!("item-{};", i));
    }
    println!("string len={} tail={}", s.len(), &s[s.len()-12..]);

    // HashMap with 1e4 inserts
    let mut m: HashMap<String, i64> = HashMap::new();
    for i in 0..10_000 {
        m.insert(format!("key-{}", i), i as i64 * 7);
    }
    println!("map len={} get-9999={:?}", m.len(), m.get("key-9999"));

    // panic with formatted message
    panic!("boom value={}", v[99_999]);
}
