//! RX-23 Layer 3 queue: many producer threads push, the V8 thread takes a whole batch per wake.
//! Single flight: a push wakes the consumer only when the consumer is idle. The consumer stays busy
//! (no more wakes) until a `take` finds the queue empty, so JS pulls the next batch itself on the next
//! event-loop turn. One wake per idle period keeps Node's TSFN from re-running inside the poll phase.
use std::sync::Mutex;

use crate::panic;

struct State<T> {
  items: Vec<T>,
  idle: bool,
}

pub struct AsyncQueue<T> {
  state: Mutex<State<T>>,
}

impl<T> Default for AsyncQueue<T> {
  fn default() -> Self {
    Self {
      state: Mutex::new(State {
        items: Vec::new(),
        idle: true,
      }),
    }
  }
}

impl<T> AsyncQueue<T> {
  /// Queues `item`. True: the consumer was idle, so the caller must wake it.
  pub fn push(&self, item: T) -> bool {
    let mut state = panic::lock(&self.state);
    state.items.push(item);
    std::mem::replace(&mut state.idle, false)
  }

  /// Everything queued so far, in push order. An empty result makes the consumer idle: the next push wakes it.
  pub fn take(&self) -> Vec<T> {
    let mut state = panic::lock(&self.state);
    state.idle = state.items.is_empty();
    std::mem::take(&mut state.items)
  }

  /// Drops the queue after a failed wake and makes the consumer idle, so a later push wakes again.
  pub fn reset(&self) -> Vec<T> {
    let mut state = panic::lock(&self.state);
    state.idle = true;
    std::mem::take(&mut state.items)
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn wakes_once_per_idle_period() {
    let q = AsyncQueue::default();
    assert!(q.push(1));
    assert!(!q.push(2));
    assert_eq!(q.take(), vec![1, 2]);
    assert!(
      !q.push(3),
      "busy after a non-empty take: the consumer pulls again itself"
    );
    assert_eq!(q.take(), vec![3]);
    assert!(q.take().is_empty());
    assert!(q.push(4), "an empty take makes the consumer idle: the next push wakes");
    assert_eq!(q.take(), vec![4]);
  }

  #[test]
  fn reset_rearms_the_wake() {
    let q = AsyncQueue::default();
    assert!(q.push(1));
    assert_eq!(q.reset(), vec![1]);
    assert!(q.push(2), "a failed wake must not leave the consumer marked busy");
  }
}
