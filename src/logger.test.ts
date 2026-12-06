import { expect, test } from "bun:test";
import { Logger, LogLevel, type LogSink } from "./logger.ts";

class RecordingSink implements LogSink {
  public readonly lines: string[] = [];

  public debug(line: string): void {
    this.lines.push(`debug ${line}`);
  }

  public info(line: string): void {
    this.lines.push(`info ${line}`);
  }

  public warn(line: string): void {
    this.lines.push(`warn ${line}`);
  }

  public error(line: string): void {
    this.lines.push(`error ${line}`);
  }
}

test("write sends one timestamped message to the matching sink method", () => {
  const levels = {
    debug: LogLevel.Debug,
    info: LogLevel.Info,
    warn: LogLevel.Warn,
    error: LogLevel.Error,
  } as const;
  for (const method of ["debug", "info", "warn", "error"] as const) {
    const sink = new RecordingSink();
    new Logger(LogLevel.Debug, sink).write(levels[method], "example operation=logger_test");
    expect(sink.lines).toEqual([
      expect.stringMatching(
        new RegExp(
          String.raw`^${method} \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z ${method.toUpperCase()} example operation=logger_test$`,
        ),
      ),
    ]);
  }
});

test("failure diagnostics include only classes and numeric metadata, without evaluating getters", () => {
  const cause = Object.assign(new TypeError("private request"), { status: 503 });
  const error = new Error("private database URL", { cause });
  error.name = "private_token";
  Object.defineProperty(error, "status", {
    get: () => {
      throw new Error("getter called");
    },
  });
  expect(Logger.failure(error)).toBe("error=Error cause=TypeError status=503");
  const { proxy, revoke } = Proxy.revocable(error, {});
  revoke();
  expect(Logger.failure(proxy)).toBe("error=unknown reason=inspection_failed");
});

test("write drops messages below the minimum level", () => {
  const sink = new RecordingSink();
  const logger = new Logger(LogLevel.Warn, sink);
  logger.write(LogLevel.Info, "example operation=hidden");
  logger.write(LogLevel.Warn, "example operation=retrying");
  expect(sink.lines).toHaveLength(1);
  expect(sink.lines[0]).toContain("operation=retrying");
});

test("fromEnv reads the level case insensitively and defaults to info", () => {
  const cases: [string | undefined, LogLevel[]][] = [
    ["WARN", [LogLevel.Warn, LogLevel.Error]],
    ["debug", [LogLevel.Debug, LogLevel.Info, LogLevel.Warn, LogLevel.Error]],
    ["error", [LogLevel.Error]],
    [undefined, [LogLevel.Info, LogLevel.Warn, LogLevel.Error]],
    ["unknown", [LogLevel.Info, LogLevel.Warn, LogLevel.Error]],
  ];
  for (const [value, expected] of cases) {
    const sink = new RecordingSink();
    const logger = Logger.fromEnv({ LOG_LEVEL: value }, sink);
    for (const level of [LogLevel.Debug, LogLevel.Info, LogLevel.Warn, LogLevel.Error]) {
      logger.write(level, "example operation=level_check");
    }
    expect(sink.lines).toHaveLength(expected.length);
  }
});
