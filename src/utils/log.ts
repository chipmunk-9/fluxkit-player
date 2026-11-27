import type { LoggerLike } from '../types';

export type LogLevel = 'silent' | 'error' | 'warn' | 'info' | 'debug';

const ORDER: Record<LogLevel, number> = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };

export class Logger {
  private level: number;
  private sink?: (level: string, message: string) => void;

  constructor(
    level: LogLevel = 'warn',
    private readonly custom?: LoggerLike,
    sink?: (level: string, message: string) => void,
  ) {
    this.level = ORDER[level] ?? ORDER.warn;
    this.sink = sink;
  }

  setSink(sink?: (level: string, message: string) => void): void {
    this.sink = sink;
  }

  private write(level: 'error' | 'warn' | 'info' | 'debug', message: string, args: unknown[]): void {
    if (ORDER[level] > this.level) return;
    this.custom?.(level, message, ...args);
    this.sink?.(level, message);
    const fn =
      level === 'error'
        ? console.error
        : level === 'warn'
          ? console.warn
          : level === 'info'
            ? console.info
            : console.debug;
    fn.call(console, `[fluxkit] ${message}`, ...args);
  }

  error(message: string, ...args: unknown[]): void {
    this.write('error', message, args);
  }

  warn(message: string, ...args: unknown[]): void {
    this.write('warn', message, args);
  }

  info(message: string, ...args: unknown[]): void {
    this.write('info', message, args);
  }

  debug(message: string, ...args: unknown[]): void {
    this.write('debug', message, args);
  }
}
