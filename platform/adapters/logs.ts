// Lấy log service trên server, dùng chung cho mọi adapter. Trang gửi kèm tuỳ chọn trong query của GET <base>/api/logs:
//   svc       khoá service (bắt buộc)
//   lines     200 | 1000 | 5000 | 20000 | all   số dòng cuối (mặc định 1000)
//   since     15m | 1h | 6h | 24h | 3d | 7d      chỉ lấy log trong khoảng này (bỏ trống: không giới hạn thời gian)
//   pod       tên pod (k8s) khi service có nhiều pod
//   container tên container trong pod (gồm cả initContainer, vd. migrate)
//   previous  1: lần chạy trước của container (sau crash)
// Chỉ nhận giá trị trong danh sách trắng (lệnh chạy trên PC/qua SSH). Kết quả bỏ mã màu ANSI, giữ tối đa MAX_BYTES cuối
// (không dùng --limit-bytes: nó cắt phần ĐẦU; k3s xoay vòng log container ở 10 MiB nên "tất cả" vẫn vừa).
import { E } from "../lib";

export const SINCE: Record<string, number> = { "15m": 900, "1h": 3600, "6h": 21600, "24h": 86400, "3d": 259200, "7d": 604800 };
const LINES = new Set(["200", "1000", "5000", "20000", "all"]);
export const MAX_BYTES = 20 * 1024 * 1024;
const NAME_OK = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

export type LogOpts = {
  lines: number | null;      // null = tất cả
  since: string | null;      // khoá của SINCE
  sinceSec: number | null;
  previous: boolean;
  pod: string | null;
  container: string | null;
};
export function logOpts(q: URLSearchParams): LogOpts {
  const l = q.get("lines") ?? "1000";
  if (!LINES.has(l)) throw new Error("Số dòng không hợp lệ");
  const s = q.get("since") || null;
  if (s && !(s in SINCE)) throw new Error("Khoảng thời gian không hợp lệ");
  const pod = q.get("pod") || null, container = q.get("container") || null;
  for (const x of [pod, container]) if (x && !NAME_OK.test(x)) throw new Error("Tên pod/container không hợp lệ");
  return { lines: l === "all" ? null : Number(l), since: s, sinceSec: s ? SINCE[s] : null, previous: q.get("previous") === "1", pod, container };
}

// Tham số kubectl logs / query của API log k8s / docker compose logs
export const kubectlArgs = (o: LogOpts) => [
  "--timestamps", `--tail=${o.lines ?? -1}`, ...(o.sinceSec ? [`--since=${o.sinceSec}s`] : []), ...(o.previous ? ["--previous"] : []),
];
export const k8sQuery = (o: LogOpts, container: string) =>
  `container=${encodeURIComponent(container)}&timestamps=true`
  + (o.lines ? `&tailLines=${o.lines}` : "") + (o.sinceSec ? `&sinceSeconds=${o.sinceSec}` : "") + (o.previous ? "&previous=true" : "");
export const composeArgs = (o: LogOpts) => `--no-color --timestamps --tail ${o.lines ?? "all"}${o.since ? ` --since ${o.since}` : ""}`;

// Bỏ mã màu/điều khiển ANSI (log NestJS, Caddy... in màu)
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g;
export const clean = (s: string) => s.replace(ANSI, "");
export function tailText(s: string) {
  if (s.length <= MAX_BYTES) return { text: clean(s), truncated: false };
  const t = s.slice(s.length - MAX_BYTES);
  return { text: clean(t.slice(t.indexOf("\n") + 1)), truncated: true };
}

// Chạy lệnh lấy log, giữ MAX_BYTES ký tự CUỐI (run() của lib chỉ giữ 200 000 ký tự đầu, không đủ cho log dài).
export async function capture(cmd: string[], timeoutMs = 60_000): Promise<{ code: number; text: string; truncated: boolean }> {
  const p = Bun.spawn(cmd, { env: E, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  let truncated = false;
  const read = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    let out = "";
    for await (const ch of s) {
      out += dec.decode(ch, { stream: true });
      if (out.length > MAX_BYTES * 1.5) { out = out.slice(out.length - MAX_BYTES); truncated = true; }
    }
    return out + dec.decode();
  };
  const [out, err] = await Promise.all([read(p.stdout), read(p.stderr)]);
  const code = await p.exited;
  clearTimeout(timer);
  let text = out;
  if (text.length > MAX_BYTES) { text = text.slice(text.length - MAX_BYTES); truncated = true; }
  if (truncated) text = text.slice(text.indexOf("\n") + 1);
  return { code, text: clean(text + (code !== 0 && err.trim() ? `\n${err.trim()}` : "")), truncated };
}
