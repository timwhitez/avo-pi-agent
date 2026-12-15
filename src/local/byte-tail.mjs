// Keep the last bytes without copying the whole capture on every write.
export class ByteTail {
  constructor(limit) {
    this.buffer = Buffer.allocUnsafe(limit);
    this.position = 0;
    this.total = 0;
  }

  append(chunk) {
    const limit = this.buffer.length;
    this.total += chunk.length;
    if (chunk.length >= limit) {
      chunk.copy(this.buffer, 0, chunk.length - limit);
      this.position = 0;
      return;
    }
    const written = chunk.copy(this.buffer, this.position);
    if (written < chunk.length) chunk.copy(this.buffer, 0, written);
    this.position = (this.position + chunk.length) % limit;
  }

  get capped() { return this.total > this.buffer.length; }

  bytes() {
    if (!this.capped) return this.buffer.subarray(0, this.total);
    return Buffer.concat([this.buffer.subarray(this.position), this.buffer.subarray(0, this.position)]);
  }
}
