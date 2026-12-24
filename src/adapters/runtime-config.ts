import { readFile } from "node:fs/promises";
import { parseRuntimeFile } from "../config.js";
import type { RuntimeSettings } from "../config.js";
import type { Logger } from "../usecases/ports/runtime.js";

export interface RuntimeConfigOptions {
  /** Null when there is no file: the settings of the start then stay. */
  file: string | null;
  pollMs: number;
  /** From the defaults and the environment. */
  startup: RuntimeSettings;
  /** Runtime keys that the environment sets and the file therefore cannot. */
  envKeys: readonly string[];
  /** Told the settings after each change of the file. */
  apply: (settings: RuntimeSettings) => void;
  logger: Logger;
}

/**
 * The runtime settings in force (ADR-037). The kubelet updates a mounted ConfigMap by swapping a link, which file events
 * miss, so the file is read again every `pollMs`. While it cannot be read nothing changes.
 */
export class RuntimeConfig {
  private inForce: RuntimeSettings;
  private content: string | null = null;
  private readable = true;
  private timer: NodeJS.Timeout | null = null;
  private reading: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: RuntimeConfigOptions) {
    this.inForce = options.startup;
  }

  get settings(): RuntimeSettings {
    return this.inForce;
  }

  /** Resolves after the first read, so that the service starts with what the file says. */
  async start(): Promise<void> {
    if (this.options.file === null) return;
    await this.reload();
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    await this.reading;
  }

  /** Reads the file once and applies it if its content is new. */
  async reload(): Promise<void> {
    const { file, startup, envKeys, apply, logger } = this.options;
    if (file === null) return;
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch (error) {
      // Once, not at every poll.
      if (this.readable) logger.warn({ file, err: error }, "The runtime configuration file cannot be read");
      this.readable = false;
      return;
    }
    this.readable = true;
    if (content === this.content) return;
    this.content = content;

    const { settings, problems } = parseRuntimeFile(content, { startup, inForce: this.inForce, envKeys });
    for (const problem of problems) logger.warn({ file, problem }, "Ignored a line of the runtime configuration file");
    this.inForce = settings;
    apply(settings);
    logger.info({ file, ...settings }, "Applied the runtime configuration");
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.reading = this.reload()
        .catch((error: unknown) => this.options.logger.error({ err: error }, "The runtime configuration could not be applied"))
        .then(() => {
          if (!this.stopped) this.schedule();
        });
    }, this.options.pollMs);
    this.timer.unref();
  }
}
