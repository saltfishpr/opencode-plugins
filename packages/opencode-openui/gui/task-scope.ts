export class TaskScope {
  private readonly handles = new Set<TaskHandle>();

  defer(run: () => Promise<void>) {
    const handle = task.defer(async () => {
      this.handles.delete(handle);
      await run();
    });
    this.handles.add(handle);
  }

  delay(seconds: number, run: () => void): () => void {
    let handle: TaskHandle | undefined;
    handle = task.delay(seconds, () => {
      if (handle) this.handles.delete(handle);
      handle = undefined;
      run();
    });
    this.handles.add(handle);
    return () => {
      if (!handle) return;
      handle.cancel();
      this.handles.delete(handle);
      handle = undefined;
    };
  }

  clear() {
    for (const handle of this.handles) handle.cancel();
    this.handles.clear();
  }
}
