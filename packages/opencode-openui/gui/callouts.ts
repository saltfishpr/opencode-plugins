type Display = Map<string, () => boolean>;

export class CalloutTimers {
  private readonly surfaces = new Map<boolean, Display>();
  private readonly cycles = new Map<string, TaskHandle>();

  update(panel: boolean, visible: Display) {
    this.surfaces.set(panel, visible);
    const active = new Set(Array.from(this.surfaces.values()).flatMap((surface) => [...surface.keys()]));
    for (const [bind, timer] of this.cycles) {
      if (!active.has(bind)) {
        timer.cancel();
        this.cycles.delete(bind);
      }
    }
    for (const bind of active) {
      if (this.cycles.has(bind)) continue;
      const timer = task.delay(3, () => {
        if (this.cycles.get(bind) !== timer) return;
        for (const surface of this.surfaces.values()) if (surface.get(bind)?.()) break;
      });
      this.cycles.set(bind, timer);
    }
  }

  clear() {
    for (const timer of this.cycles.values()) timer.cancel();
    this.cycles.clear();
    this.surfaces.clear();
  }
}
