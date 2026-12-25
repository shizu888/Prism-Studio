export interface CvMatLike {
  cols: number;
  rows: number;
  data: Uint8Array;
  clone(): CvMatLike;
  copyTo(dst: CvMatLike): void;
  roi(rect: any): CvMatLike;
  doublePtr(r: number, c: number): Float64Array;
  delete(): void;
}

export class MatScope {
  private readonly tracked = new Set<{ delete(): void }>();

  track<T extends { delete(): void }>(obj: T): T {
    this.tracked.add(obj);
    return obj;
  }

  mat(cv: any): CvMatLike {
    return this.track(new cv.Mat());
  }

  fromRGBA(cv: any, data: Uint8ClampedArray, width: number, height: number): CvMatLike {
    const m = cv.matFromArray(height, width, cv.CV_8UC4, data);
    return this.track(m);
  }

  dispose(): void {
    for (const obj of this.tracked) {
      try {
        obj.delete();
      } catch {
        // ignore double delete
      }
    }
    this.tracked.clear();
  }
}

export function runWithMatScope<T>(fn: (scope: MatScope) => T): T {
  const scope = new MatScope();
  try {
    return fn(scope);
  } finally {
    scope.dispose();
  }
}
