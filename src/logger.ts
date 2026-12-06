export enum LogLevel {
  Debug,
  Info,
  Warn,
  Error,
}

/** Where formatted lines go. `console` satisfies it; tests pass a recorder instead. */
export interface LogSink {
  debug(line: string): void;
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

export class Logger {
  /** Longer identifiers are cut so one field cannot swamp a log line. */
  private static readonly FIELD_MAX_LENGTH = 80;

  public constructor(
    private readonly minimum: LogLevel,
    private readonly sink: LogSink = console,
  ) {}

  /** Reads the threshold once at startup, so a changed `LOG_LEVEL` needs a restart. */
  public static fromEnv(
    env: Record<string, string | undefined> = process.env,
    sink: LogSink = console,
  ): Logger {
    return new Logger(Logger.parseLevel(env.LOG_LEVEL), sink);
  }

  public write(level: LogLevel, message: string): void {
    if (level < this.minimum) return;
    const line = `${new Date().toISOString()} ${LogLevel[level].toUpperCase()} ${message}`;

    switch (level) {
      case LogLevel.Debug:
        this.sink.debug(line);
        break;
      case LogLevel.Info:
        this.sink.info(line);
        break;
      case LogLevel.Warn:
        this.sink.warn(line);
        break;
      case LogLevel.Error:
        this.sink.error(line);
        break;
      default: {
        const unreachable: never = level;
        throw new Error(`Unknown log level ${String(unreachable)}`);
      }
    }
  }

  /** Keep known non-secret identifiers within a single field, including on malformed input. */
  public static field(value: string): string {
    return value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, Logger.FIELD_MAX_LENGTH) || "unknown";
  }

  /** Never log error names supplied on the instance, messages, stacks, URLs or SDK request data. */
  public static failure(error: unknown): string {
    try {
      const fields = [`error=${Logger.errorClass(error)}`];
      const cause = Logger.ownValue(error, "cause");
      if (cause !== undefined) fields.push(`cause=${Logger.errorClass(cause)}`);
      for (const key of ["status", "code"]) {
        const value = Logger.ownValue(error, key) ?? Logger.ownValue(cause, key);
        if (typeof value === "number" && Number.isSafeInteger(value))
          fields.push(`${key}=${value}`);
      }
      return fields.join(" ");
    } catch {
      // Even reflection on unknown errors can fail (e.g. if it is a revoked Proxy).
      return "error=unknown reason=inspection_failed";
    }
  }

  private static ownValue(value: unknown, key: string): unknown {
    if ((typeof value === "object" && value !== null) || typeof value === "function") {
      return Object.getOwnPropertyDescriptor(value, key)?.value;
    }
    return undefined;
  }

  private static errorClass(value: unknown): string {
    if (!(value instanceof Error)) return value === null ? "null" : typeof value;
    const prototype: unknown = Object.getPrototypeOf(value);
    const name = Logger.ownValue(Logger.ownValue(prototype, "constructor"), "name");
    return typeof name === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(name) ? name : "Error";
  }

  private static parseLevel(value: string | undefined): LogLevel {
    switch (value?.toLowerCase()) {
      case "debug":
        return LogLevel.Debug;
      case "warn":
        return LogLevel.Warn;
      case "error":
        return LogLevel.Error;
      default:
        return LogLevel.Info;
    }
  }
}

export const logger = Logger.fromEnv();
