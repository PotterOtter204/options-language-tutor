// Cooperative cancellation for the engine's flows: a task is a flag and the hooks to run when it is
// raised. Work that belongs to a task checks it after every await and stops by throwing
// CancellationError; timers and waits register hooks so that cancelling ends them at once.

import { CancellationError } from "./errors.js";

export class Task {
  constructor() {
    this.cancelled = false;
    this.hooks = [];
  }

  /** Raise the flag and run every hook once. Safe to call again. */
  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    const hooks = this.hooks;
    this.hooks = [];
    for (const h of hooks) {
      try {
        h();
      } catch (e) {
        console.error(e);
      }
    }
  }

  /** Run `fn` when the task is cancelled (at once if it already is). Returns the function that removes it. */
  onCancel(fn) {
    if (this.cancelled) {
      fn();
      return () => {};
    }
    this.hooks.push(fn);
    return () => {
      const i = this.hooks.indexOf(fn);
      if (i >= 0) this.hooks.splice(i, 1);
    };
  }

  /** Throws CancellationError once the task is cancelled. */
  check() {
    if (this.cancelled) throw new CancellationError();
  }
}

/** `Task.sleep`: waits `seconds`; rejects with CancellationError when `task` is (or gets) cancelled. */
export function sleep(task, seconds) {
  return new Promise((resolve, reject) => {
    if (task?.cancelled) {
      reject(new CancellationError());
      return;
    }
    let off = () => {};
    const timer = setTimeout(() => {
      off();
      if (task?.cancelled) reject(new CancellationError());
      else resolve();
    }, Math.max(0, seconds * 1000));
    if (task) {
      off = task.onCancel(() => {
        clearTimeout(timer);
        reject(new CancellationError());
      });
    }
  });
}

/** `try? await Task.sleep`: waits `seconds`, or less when `task` is cancelled; never rejects. */
export function nap(task, seconds) {
  return sleep(task, seconds).catch(() => {});
}
