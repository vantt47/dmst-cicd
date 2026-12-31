// Dump CSDL của một môi trường ra tệp .sql.gz để tải về (nút "Dump DB" ở trang môi trường, web/dump-db.js).
// Chỉ ĐỌC CSDL: chạy pg_dump có sẵn trong container CSDL (đúng phiên bản máy chủ) rồi chuyển về PC qua kubectl exec / ssh.
// Chạy nền vì Cloudflare cắt yêu cầu quá 100 giây: POST bắt đầu, trang hỏi trạng thái, xong mới tải tệp.
// kubectl exec có thể đứt giữa chừng mà vẫn thoát mã 0, nên phải giải nén thử và thấy dòng kết thúc của pg_dump mới coi là đủ.
// Tệp chứa dữ liệu thật của staging: nằm ở WORK/db-dump, tự xoá sau GIU_PHUT phút. Lượt đã xong ghi vào kv
// `dumps` để server thay bản/khởi động lại vẫn tải được.
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { kvGet, kvSet } from "./db";
import { WORK, must, newId, now, shq } from "./lib";

export type DbCfg = { user?: string; name: string } & (
  | { via: "k8s"; kubeconfig: string; ns: string; pod?: string; selector?: string; container: string } // pod cố định, hoặc chọn theo nhãn
  | { via: "compose"; sshHost: string; remoteDir: string; service: string }
);
export type Dump = { id: string; status: "running" | "ok" | "failed"; user: string; created: string; ended?: string; bytes: number; file: string; error?: string };

const DIR = join(WORK, "db-dump");
const HAN_MS = 20 * 60_000;
export const GIU_PHUT = 30;
mkdirSync(DIR, { recursive: true });

const dumps = new Map<string, Dump>(); // khoá "<dự án>/<môi trường>", chỉ giữ lượt gần nhất
export const dumpOf = (target: string) => dumps.get(target) ?? null;
export const dumpPath = (d: Dump) => join(DIR, d.id + ".sql.gz");
export const activeDumps = () => [...dumps.values()].filter((d) => d.status === "running").length;
const xoaTep = (d: Dump) => { try { rmSync(dumpPath(d), { force: true }); } catch {} };
const luu = () => kvSet("dumps", Object.fromEntries([...dumps].filter(([, d]) => d.status === "ok")));
function henXoa(target: string, d: Dump) {
  setTimeout(() => { xoaTep(d); if (dumps.get(target) === d) { dumps.delete(target); luu(); } }, Math.max(0, Date.parse(d.ended!) + GIU_PHUT * 60_000 - Date.now()));
}
// Khởi động: nhận lại các lượt đã xong còn hạn, xoá tệp còn lại (tệp đang có người tải thì Windows không cho xoá, bỏ qua)
for (const [t, d] of Object.entries(kvGet<Record<string, Dump>>("dumps") ?? {})) if (existsSync(dumpPath(d))) { dumps.set(t, d); henXoa(t, d); }
for (const f of readdirSync(DIR)) if (![...dumps.values()].some((d) => f === d.id + ".sql.gz")) { try { rmSync(join(DIR, f), { force: true }); } catch {} }

async function lenh(c: DbCfg): Promise<string[]> {
  const pg = ["pg_dump", "-Z", "6", "--no-owner", "--no-acl", ...(c.user ? ["-U", c.user] : []), "-d", c.name];
  if (c.via === "compose") {
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=30", c.sshHost,
      `cd ${shq(c.remoteDir)} && docker compose exec -T ${shq(c.service)} ${pg.map(shq).join(" ")}`];
  }
  const kc = ["kubectl", "--kubeconfig", c.kubeconfig, "-n", c.ns];
  const pod = c.pod ?? (await must([...kc, "--request-timeout=20s", "get", "pods", "-l", c.selector!, "-o", "jsonpath={.items[0].metadata.name}"], { quiet: true })).trim();
  if (!pod) throw new Error("Không thấy pod CSDL");
  return [...kc, "exec", pod, "-c", c.container, "--", ...pg];
}

// Giải nén cả tệp (hỏng/thiếu đuôi gzip thì ném lỗi), kiểm dòng kết thúc của pg_dump ở cuối.
async function kiemTep(path: string) {
  let duoi = "";
  const gz = createGunzip(), src = createReadStream(path);
  src.on("error", (e) => gz.destroy(e));
  try { for await (const ch of src.pipe(gz)) duoi = (duoi + (ch as Buffer).toString("latin1")).slice(-4096); }
  catch (e: any) { throw new Error(`Tệp dump nhận về bị thiếu hoặc hỏng (${e?.message ?? e}), thử lại`); }
  if (!duoi.includes("PostgreSQL database dump complete")) throw new Error("Tệp dump nhận về bị thiếu phần cuối, thử lại");
}

async function chay(c: DbCfg, d: Dump) {
  const p = Bun.spawn(await lenh(c), { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let quaHan = false;
  const t = setTimeout(() => { quaHan = true; p.kill(); }, HAN_MS);
  try {
    const err = new Response(p.stderr).text();
    const w = Bun.file(dumpPath(d)).writer();
    try { for await (const ch of p.stdout) { w.write(ch); d.bytes += ch.length; await w.flush(); } }
    finally { await w.end(); }
    const code = await p.exited;
    if (quaHan) throw new Error(`Dump quá ${HAN_MS / 60_000} phút không xong, đã dừng`);
    if (code !== 0) throw new Error(`pg_dump lỗi (mã ${code}): ${(await err).trim().split("\n").slice(-3).join(" | ")}`);
  } finally { clearTimeout(t); p.kill(); }
  await kiemTep(dumpPath(d));
}

// Bắt đầu một lượt dump. Đang có lượt chạy thì trả lại lượt đó (started = false).
export function startDump(target: string, c: DbCfg, user: string, after: (d: Dump) => void): { d: Dump; started: boolean } {
  const cu = dumps.get(target);
  if (cu?.status === "running") return { d: cu, started: false };
  if (cu) xoaTep(cu);
  const id = newId();
  const luc = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-"); // giờ Việt Nam
  const d: Dump = { id, status: "running", user, created: now(), bytes: 0, file: `${target.replace("/", "-")}-${luc}.sql.gz` };
  dumps.set(target, d);
  chay(c, d).then(() => { d.status = "ok"; }, (e) => { d.status = "failed"; d.error = String(e?.message ?? e); xoaTep(d); }).then(() => {
    d.ended = now();
    luu();
    if (d.status === "ok") henXoa(target, d);
    after(d);
  }).catch((e) => console.error(`[${target}] dump CSDL:`, e));
  return { d, started: true };
}
