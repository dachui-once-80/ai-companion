/**
 * 日志脱敏：只输出错误名、错误码和一段已脱敏、截断的说明。
 * 不输出 stack、socket、cause 链里的对象，也不输出代理地址和各类密钥。
 * 纯函数，不读环境变量，不打开数据库。
 */

const MAX_MESSAGE_CHARS = 200;
const MAX_CAUSE_DEPTH = 3;

const REDACTIONS: Array<[RegExp, string]> = [
  // URL 里的账号密码：http://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@"],
  // 本机代理地址（端口属于本机环境）
  [/\b(?:https?|socks5?h?):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/gi, "[proxy]"],
  // Google API key
  [/AIza[0-9A-Za-z_-]{20,}/g, "[redacted-key]"],
  // Gemini 临时令牌
  [/auth_tokens\/[A-Za-z0-9_-]+/g, "auth_tokens/[redacted]"],
  // Authorization / Bearer
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  // tvly- 开头的 Tavily key
  [/\btvly-[A-Za-z0-9_-]{8,}/g, "[redacted-key]"],
  // key=xxx / token=xxx / api_key: xxx / secret=xxx
  [
    /\b((?:api[_-]?)?key|token|secret|password|authorization|access_token)(\s*[=:]\s*)["']?[^\s"'&,;]+/gi,
    "$1$2[redacted]",
  ],
  // 很长的连续 token 样字符串
  [/\b[A-Za-z0-9_-]{40,}\b/g, "[redacted]"],
];

export function redactSecrets(text: string): string {
  let out = text;

  for (const [pattern, replacement] of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }

  return out;
}

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();

  return oneLine.length > MAX_MESSAGE_CHARS
    ? `${oneLine.slice(0, MAX_MESSAGE_CHARS)}…`
    : oneLine;
}

function readCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;

  const record = error as { code?: unknown; status?: unknown };

  if (typeof record.code === "string" || typeof record.code === "number") {
    return String(record.code);
  }

  if (typeof record.status === "number") return `HTTP ${record.status}`;

  return null;
}

function describeOne(error: unknown): string {
  if (error instanceof Error) {
    const code = readCode(error);
    const head = code ? `${error.name} (${code})` : error.name;
    const message = clip(redactSecrets(error.message));

    return message ? `${head}: ${message}` : head;
  }

  if (typeof error === "string") return clip(redactSecrets(error));

  const code = readCode(error);

  return code ? `non-Error (${code})` : "non-Error value";
}

/**
 * 把任意错误压成一行可打印的说明。会沿 `cause` 往下走，最多几层，
 * 这样「fetch failed」背后的代理错误码仍能看到。
 */
export function describeError(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current === undefined || current === null || seen.has(current)) break;

    seen.add(current);
    parts.push(describeOne(current));

    current =
      typeof current === "object" && "cause" in current
        ? (current as { cause?: unknown }).cause
        : undefined;
  }

  return parts.length > 0 ? parts.join(" <- ") : "unknown error";
}
