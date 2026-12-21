export type LogLevel = "debug" | "info" | "warn" | "error";

const RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(message: string, extra?: Record<string, unknown>): void;
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 6) return "***";
  return `${phone.slice(0, Math.min(5, phone.length - 4))}***${digits.slice(-4)}`;
}

/** Masks anything in free text that looks like a phone number, such as a Twilio error message. */
export function maskPhonesIn(text: string): string {
  return text.replace(/\+?\d[\d\s().-]{6,}\d/g, (match) => maskPhone(match));
}

/** Close reasons are short status text. Strip anything that looks like a phone number. */
export function socketCloseReason(reason: unknown): string {
  let text = "";
  if (typeof reason === "string") text = reason;
  else if (reason instanceof Uint8Array) text = Buffer.from(reason).toString("utf8");
  else if (reason == null) text = "";
  else text = String(reason);
  const masked = maskPhonesIn(text);
  return masked.replace(/\s+/g, " ").trim().slice(0, 180);
}

export function createLogger(level: LogLevel): Logger {
  const floor = RANK[level] ?? RANK.info;
  const write = (at: LogLevel, message: string, extra?: Record<string, unknown>) => {
    if (RANK[at] < floor) return;
    const line = {
      time: new Date().toISOString(),
      level: at,
      message,
      ...extra,
    };
    const text = JSON.stringify(line);
    if (at === "error" || at === "warn") console.error(text);
    else console.log(text);
  };
  return {
    debug: (message, extra) => write("debug", message, extra),
    info: (message, extra) => write("info", message, extra),
    warn: (message, extra) => write("warn", message, extra),
    error: (message, extra) => write("error", message, extra),
  };
}
