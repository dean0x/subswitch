import type { Logger } from "./logger.js";
import { appendRotatingPrivateFile, type PrivateFileRotation } from "./private-file.js";

const MAX_QUEUED_RECORDS = 32;

export interface PrivateJsonlWriterOptions extends Omit<PrivateFileRotation, "extension"> {
  readonly recordBytes: number;
  readonly droppedCode: string;
  readonly unavailableCode: string;
}

/** Serial private appends with a fixed backlog and at most one warning per writer. */
export class PrivateJsonlWriter {
  private readonly target: PrivateFileRotation;
  private pending = Promise.resolve();
  private queued = 0;
  private warned = false;

  constructor(private readonly options: PrivateJsonlWriterOptions, private readonly logger: Pick<Logger, "log">) {
    const { directory, stem, maxBytes, fileCount, privateRoot } = options;
    this.target = { directory, stem, extension: "jsonl", maxBytes, fileCount, privateRoot };
  }

  record(value: object): void {
    const line = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(line) > this.options.recordBytes || this.queued >= MAX_QUEUED_RECORDS) {
      this.warn(this.options.droppedCode);
      return;
    }
    this.queued++;
    this.pending = this.pending
      .then(() => appendRotatingPrivateFile(this.target, line))
      .catch(() => this.warn(this.options.unavailableCode))
      .finally(() => this.queued--);
  }

  async flush(): Promise<void> {
    await this.pending;
  }

  private warn(code: string): void {
    if (this.warned) return;
    this.warned = true;
    try {
      this.logger.log("warn", code);
    } catch {
      /* Diagnostics remain optional. */
    }
  }
}
