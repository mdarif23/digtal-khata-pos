// A mount immediately undone by Strict Mode or navigation should not issue
// another API request. Return cleanup to cancel before the microtask runs.
export function scheduleLoad(load: () => Promise<unknown>) {
  let canceled = false;
  queueMicrotask(() => {
    if (!canceled) void load();
  });
  return () => {
    canceled = true;
  };
}
