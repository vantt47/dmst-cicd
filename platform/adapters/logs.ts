// Lấy log service trên server, dùng chung cho mọi adapter. Trang gửi kèm tuỳ chọn trong query của GET <base>/api/logs:
//   svc       khoá service (bắt buộc)
//   lines     200 | 1000 | 5000 | 20000 | all   số dòng cuối (mặc định 1000)
//   since     15m | 1h | 6h | 24h | 3d | 7d      chỉ lấy log trong khoảng này (bỏ trống: không giới hạn thời gian)
//   pod       tên pod (k8s) khi service có nhiều pod
//   container tên container trong pod (gồm cả initContainer, vd. migrate)
//   previous  1: lần chạy trước của container (sau crash)
// Chỉ nhận giá trị trong danh sách trắng (lệnh chạy trên PC/qua SSH). Kết quả bỏ mã màu ANSI, giữ tối đa MAX_BYTES cuối
// (không dùng --limit-bytes: nó cắt phần ĐẦU; k3s xoay vòng log container ở 10 MiB nên "tất cả" vẫn vừa).
// Không import ../lib (lib tạo thư mục WORK + secrets khi nạp): các trang riêng cũ cũng import tệp này.
const E = process.env;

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

// Log qua kubectl, pod chọn theo nhãn app=<app> (mới nhất, chưa Terminating). Dùng cho adapter k8s-ctr và các trang riêng
// tvc-stg, thuy-san-stg, xang-dau-stg. container: container mặc định (bỏ trống: container chính đầu tiên); ref: đối tượng
// đọc log khi không thấy pod nào; extraLog: initContainer kèm 60 dòng cuối ở đầu khi xem mặc định (vd. migrate).
export async function kubectlLogs(q: URLSearchParams, a: { kubeconfig: string; ns: string; app: string; container?: string; ref?: string; extraLog?: string }) {
  const o = logOpts(q);
  const kc = ["kubectl", "--kubeconfig", a.kubeconfig, "-n", a.ns];
  const lp = await capture([...kc, "get", "pods", "-l", `app=${a.app}`, "-o", "json"], 20_000);
  if (lp.code !== 0) throw new Error(`kubectl lỗi: ${lp.text.trim().split("\n").slice(-2).join(" ")}`);
  const items: any[] = (JSON.parse(lp.text).items ?? []).sort((x: any, y: any) => (y.metadata.creationTimestamp ?? "").localeCompare(x.metadata.creationTimestamp ?? ""));
  const target = items.find((p) => p.metadata.name === o.pod) ?? items.find((p) => !p.metadata.deletionTimestamp) ?? items[0];
  if (!target && !a.ref) throw new Error("Không có pod");
  const containers: string[] = target
    ? [...(target.spec.initContainers ?? []), ...(target.spec.containers ?? [])].map((c: any) => c.name)
    : [a.container!, ...(a.extraLog ? [a.extraLog] : [])].filter(Boolean);
  const def = a.container ?? target?.spec.containers[0].name;
  const c = o.container && containers.includes(o.container) ? o.container : def;
  const ref = target ? `pod/${target.metadata.name}` : a.ref!;
  const kl = (container: string, args: string[]) => capture([...kc, "logs", ref, ...(container ? ["-c", container] : []), ...args]);
  const r = await kl(c, kubectlArgs(o));
  const extra = a.extraLog && !o.container && !o.previous && c === def && containers.includes(a.extraLog) ? await kl(a.extraLog, ["--tail=60"]) : null;
  const text = (extra?.code === 0 && extra.text.trim() ? `── ${a.extraLog} (60 dòng cuối)\n${extra.text.trim()}\n── ${c}\n` : "") + r.text;
  return { pod: target?.metadata.name ?? ref, pods: items.map((p) => p.metadata.name as string), container: c, containers, svc: `${ref} -c ${c}`, text, truncated: r.truncated };
}
