/**
 * 日志脱敏契约：纯函数，不联网、不打开数据库。
 */
import assert from "node:assert/strict";
import { describeError, redactSecrets } from "../logSafe.ts";

// --- 1) 各类密钥被替换 ---
const KEY = "AIzaSyA1234567890abcdefghijklmnopqrstu";
assert.equal(redactSecrets(`url?key=${KEY}`).includes(KEY), false);
assert.equal(redactSecrets(`x ${KEY} y`).includes(KEY), false);
assert.equal(
  redactSecrets("Authorization: Bearer abc.def-123_456").includes("abc.def"),
  false,
);
assert.equal(
  redactSecrets("auth_tokens/abcDEF123_-xyz").includes("abcDEF123"),
  false,
);
assert.equal(redactSecrets("tvly-abcdefghijklmnop").includes("abcdefgh"), false);
assert.equal(
  redactSecrets("proxy http://user:pa55word@10.0.0.1:8080 failed").includes(
    "pa55word",
  ),
  false,
);
assert.equal(
  redactSecrets("proxy http://127.0.0.1:1082 failed").includes("1082"),
  false,
);
assert.equal(
  redactSecrets("secret=super-secret-value rest").includes("super-secret-value"),
  false,
);

// --- 2) 普通说明保持可读 ---
assert.equal(
  redactSecrets("User location is not supported"),
  "User location is not supported",
);
assert.equal(redactSecrets("[Gemini] token creation failed"), "[Gemini] token creation failed");

// --- 3) describeError：保留名字、错误码和 cause 链，不带 stack / socket ---
const socketCause = Object.assign(new Error("other side closed"), {
  name: "SocketError",
  code: "UND_ERR_SOCKET",
  socket: { secret: "should-not-appear" },
});
const proxyCause = Object.assign(new Error("Proxy Connection failed"), {
  name: "ProxyConnectionError",
  code: "UND_ERR_PRX_CONN",
  cause: socketCause,
});
const top = new TypeError("fetch failed", { cause: proxyCause });
const line = describeError(top);

assert.match(line, /TypeError: fetch failed/);
assert.match(line, /UND_ERR_PRX_CONN/);
assert.match(line, /UND_ERR_SOCKET/);
assert.equal(line.includes("should-not-appear"), false);
assert.equal(line.includes("\n"), false);
assert.equal(line.includes(" at "), false);

// --- 4) message 里的密钥与代理地址不外泄 ---
const leaky = new Error(`bad request ?key=${KEY} via http://127.0.0.1:1082`);
const leakyLine = describeError(leaky);
assert.equal(leakyLine.includes(KEY), false);
assert.equal(leakyLine.includes("1082"), false);

// --- 5) 超长 message 被截断；循环 cause 不死循环 ---
assert.ok(describeError(new Error("x ".repeat(2000))).length < 300);
const loopA: Error & { cause?: unknown } = new Error("a");
const loopB: Error & { cause?: unknown } = new Error("b", { cause: loopA });
loopA.cause = loopB;
assert.ok(describeError(loopA).length < 300);

// --- 6) 非 Error 值 ---
assert.equal(describeError(undefined), "unknown error");
assert.equal(describeError({ secret: "nope" }), "non-Error value");
assert.equal(describeError({ status: 429 }), "non-Error (HTTP 429)");

console.log("[logSafe.check] ok");
