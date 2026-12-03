/**
 * A binary heap — ported from tinyqueue 3.0.0 (https://github.com/mourner/tinyqueue), with types and a `replaceTop`.
 *
 * ISC License. Copyright (c) 2017, Vladimir Agafonkin. Permission to use, copy, modify, and/or distribute this software
 * for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission
 * notice appear in all copies. THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO
 * THIS SOFTWARE. (Full text: THIRD_PARTY_NOTICES.md.)
 *
 * @module
 */
export class TinyQueue<T> {
  data: T[];
  length: number;

  constructor(
    data: T[] = [],
    readonly compare: (a: T, b: T) => number,
  ) {
    this.data = data;
    this.length = data.length;
    if (this.length > 0) for (let i = (this.length >> 1) - 1; i >= 0; i--) this.down(i);
  }

  push(item: T): void {
    this.data.push(item);
    this.up(this.length++);
  }

  pop(): T | undefined {
    if (this.length === 0) return undefined;
    const top = this.data[0];
    const bottom = this.data.pop()!;
    if (--this.length > 0) {
      this.data[0] = bottom;
      this.down(0);
    }
    return top;
  }

  peek(): T | undefined {
    return this.data[0];
  }

  /** Replaces the top item and restores the heap (pop + push in one sift). */
  replaceTop(item: T): void {
    this.data[0] = item;
    this.down(0);
  }

  private up(pos: number): void {
    const { data, compare } = this;
    const item = data[pos]!;
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      const current = data[parent]!;
      if (compare(item, current) >= 0) break;
      data[pos] = current;
      pos = parent;
    }
    data[pos] = item;
  }

  private down(pos: number): void {
    const { data, compare } = this;
    const halfLength = this.length >> 1;
    const item = data[pos]!;
    while (pos < halfLength) {
      let bestChild = (pos << 1) + 1;
      const right = bestChild + 1;
      if (right < this.length && compare(data[right]!, data[bestChild]!) < 0) bestChild = right;
      if (compare(data[bestChild]!, item) >= 0) break;
      data[pos] = data[bestChild]!;
      pos = bestChild;
    }
    data[pos] = item;
  }
}
