// A slow provider must not block other deadlines or start a second copy of itself.
export function independentSweep(
  name: string,
  job: () => Promise<unknown>,
  report: (name: string, error: unknown) => void = (name, error) =>
    console.error("Scheduled sweep failed", name, error),
) {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await job();
    } catch (error) {
      report(name, error);
    } finally {
      running = false;
    }
  };
}
