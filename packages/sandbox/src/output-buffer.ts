// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import { redactSecrets, type RedactSecretsOptions } from '@nexaforge/security';

export interface BoundedOutputOptions {
  readonly maxBytes?: number;
  readonly redactOpts?: RedactSecretsOptions;
}

export interface FinalizedOutput {
  readonly text: string;
  readonly totalBytesObserved: number;
  readonly retainedBytes: number;
  readonly truncated: boolean;
  readonly redactionCount: number;
  readonly sha256: string;
}

const DEFAULT_MAX_OUTPUT_BYTES = 20 * 1024 * 1024; // 20 MiB per SC-PROC-04
const CARRY_WINDOW_CHARS = 512;
const TRUNCATION_MARKER = '\n...[NEXAFORGE_OUTPUT_TRUNCATED]...\n';

/**
 * Streaming bounded output collector (`SC-PROC-04`, `SC-SECRET-03`):
 * - Maintains a carry window across chunk boundaries so secrets split mid-token are still redacted.
 * - Caps retained memory at `maxBytes` (retaining head up to cap + truncation marker, or ring tail if `mode='ring'`).
 * - Computes SHA-256 digest over the redacted stream.
 */
export class BoundedOutputCollector {
  private readonly maxBytes: number;
  private readonly redactOpts: RedactSecretsOptions | undefined;
  private readonly mode: 'cap' | 'ring';
  private readonly hash = crypto.createHash('sha256');
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });

  private carry = '';
  private chunks: Buffer[] = [];
  private retainedBytes = 0;
  private totalBytesObserved = 0;
  private truncated = false;
  private redactionCount = 0;
  private finalized: FinalizedOutput | null = null;

  public constructor(opts?: BoundedOutputOptions & { readonly mode?: 'cap' | 'ring' }) {
    this.maxBytes = Math.max(256, opts?.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    this.redactOpts = opts?.redactOpts;
    this.mode = opts?.mode ?? 'cap';
  }

  public push(chunk: Buffer | Uint8Array | string): string {
    if (this.finalized !== null) {
      throw new Error('BoundedOutputCollector is already finalized');
    }

    const rawBytes =
      typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.byteLength;
    this.totalBytesObserved += rawBytes;

    const decoded =
      typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    this.carry += decoded;

    if (this.carry.length <= CARRY_WINDOW_CHARS) {
      return '';
    }

    const targetIdx = this.carry.length - CARRY_WINDOW_CHARS;
    const newlineIdx = this.carry.lastIndexOf('\n', targetIdx);
    const splitIdx = newlineIdx !== -1 ? newlineIdx + 1 : targetIdx;

    const toProcess = this.carry.slice(0, splitIdx);
    this.carry = this.carry.slice(splitIdx);
    return this.commitSegment(toProcess);
  }

  public finalize(): FinalizedOutput {
    if (this.finalized !== null) {
      return this.finalized;
    }

    const tail = this.decoder.decode();
    if (tail.length > 0) {
      this.carry += tail;
    }
    if (this.carry.length > 0) {
      this.commitSegment(this.carry);
      this.carry = '';
    }

    let combined = Buffer.concat(this.chunks).toString('utf8');
    if (this.truncated && this.mode === 'cap') {
      combined += TRUNCATION_MARKER;
    } else if (this.truncated && this.mode === 'ring') {
      combined = `${TRUNCATION_MARKER}${combined}`;
    }

    const result: FinalizedOutput = {
      text: combined,
      totalBytesObserved: this.totalBytesObserved,
      retainedBytes: Buffer.byteLength(combined, 'utf8'),
      truncated: this.truncated,
      redactionCount: this.redactionCount,
      sha256: this.hash.digest('hex'),
    };
    this.finalized = result;
    this.chunks = [];
    return result;
  }

  private commitSegment(segment: string): string {
    const redacted = redactSecrets(segment, this.redactOpts);
    this.redactionCount += redacted.redactionCount;
    const buf = Buffer.from(redacted.text, 'utf8');
    this.hash.update(buf);

    if (this.mode === 'cap') {
      if (this.retainedBytes < this.maxBytes) {
        const remaining = this.maxBytes - this.retainedBytes;
        if (buf.byteLength <= remaining) {
          this.chunks.push(buf);
          this.retainedBytes += buf.byteLength;
        } else {
          this.chunks.push(buf.subarray(0, remaining));
          this.retainedBytes = this.maxBytes;
          this.truncated = true;
        }
      } else {
        this.truncated = true;
      }
      return redacted.text;
    }

    // Ring mode: keep the newest `maxBytes` bytes.
    if (buf.byteLength >= this.maxBytes) {
      this.chunks = [buf.subarray(buf.byteLength - this.maxBytes)];
      this.retainedBytes = this.maxBytes;
      this.truncated = true;
      return redacted.text;
    }

    this.chunks.push(buf);
    this.retainedBytes += buf.byteLength;
    while (this.retainedBytes > this.maxBytes && this.chunks.length > 0) {
      this.truncated = true;
      const head = this.chunks[0];
      if (!head) {
        break;
      }
      const overflow = this.retainedBytes - this.maxBytes;
      if (head.byteLength <= overflow) {
        this.chunks.shift();
        this.retainedBytes -= head.byteLength;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.retainedBytes -= overflow;
      }
    }
    return redacted.text;
  }
}
