//! RX-23 Layer 3 queue: many producer threads push, the V8 thread drains a whole batch per wake.
//! A push wakes the consumer only when the queue was empty, so a burst of requests costs one wake
//! (one JS entry) and a lone request costs one wake too: nothing waits for a batch to fill.
use std::sync::Mutex;

use crate::panic;

pub struct AsyncQueue<T> {
  items: Mutex<Vec<T>>,
}

impl<T> Default for AsyncQueue<T> {
  fn default() -> Self {
    Self {
      items: Mutex::new(Vec::new()),
    }
  }
}

impl<T> AsyncQueue<T> {
  /// Queues `item`. True: the queue was empty, so the caller must wake the consumer.
  pub fn push(&self, item: T) -> bool {
    let mut items = panic::lock(&self.items);
    let wake = items.is_empty();
    items.push(item);
    wake
  }

  /// Everything queued so far, in push order. The next push after this wakes the consumer again.
  pub fn drain(&self) -> Vec<T> {
    std::mem::take(&mut *panic::lock(&self.items))
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn wakes_once_per_batch() {
    let q = AsyncQueue::default();
    assert!(q.push(1));
    assert!(!q.push(2));
    assert!(!q.push(3));
    assert_eq!(q.drain(), vec![1, 2, 3]);
    assert!(q.push(4), "a push after a drain wakes again");
    assert_eq!(q.drain(), vec![4]);
    assert!(q.drain().is_empty());
  }
}
