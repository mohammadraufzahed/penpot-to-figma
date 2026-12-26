export interface ImportWarning {
  shapeId?: string;
  shapeName?: string;
  nodeId?: string;
  message: string;
}

export class WarningCollector {
  readonly warnings: ImportWarning[] = [];
  private count = 0;

  merge(samples: ImportWarning[], count: number): void {
    this.count += count;
    this.warnings.push(...samples.slice(0, 200 - this.warnings.length));
  }

  add(message: string, shape?: { id?: string; name?: string }): void {
    this.count++;
    if (this.warnings.length < 200)
      this.warnings.push({
        message,
        shapeId: shape?.id,
        shapeName: shape?.name,
      });
  }

  get size(): number {
    return this.count;
  }
}
