// Giám sát cicd.dmst.vn: cập nhật mã không ngắt trang. start.ps1 chạy tệp này, tệp này chạy server.ts.
//   - Giữ cổng công khai (PORT, 8090) và cloudflared suốt; mỗi kết nối TCP được nối tới bản server.ts đang phục vụ.
//   - server.ts thấy origin/main có mã mới, đợi lúc rảnh rồi báo "update": lấy mã mới, chạy bản mới ở khe còn lại, chờ nó
//     trả lời được mới chuyển kết nối sang; bản cũ trả lời nốt rồi tự thoát. Bản mới không lên: giữ bản cũ, trả mã về commit cũ.
//   - Bản đang phục vụ bị sập: chạy lại; kết nối đến trong lúc đó được giữ chờ (tối đa CHO_MS) thay vì báo lỗi 502.
// Chỉ khi chính tệp này đổi thì mới phải thoát để start.ps1 chạy lại (ngắt vài giây); start.ps1 đổi thì khởi động lại task.
import { connect, createServer, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { E, PORT, PREVIEW, children, keepAlive, lifecycle, now, run, secret } from "./lib";

const CHO_MS = 30_000;
const KHOE_MS = Number(E.KHOE_MS ?? 60_000);
// Mỗi khe có cổng trang và cổng kubectl proxy riêng để hai bản chạy cùng lúc (start.ps1 $Ports phải có đủ các cổng này)
type Khe = { ten: string; port: number; env: Record<string, string> };
const khe = (ten: string, port: number, san: number, tvc: number): Khe => ({ ten, port, env: { PORT: String(port), SAN_STG_PROXY_PORT: String(san), TVC_PROXY_PORT: String(tvc) } });
const KHE = [khe("A", PORT + 1, PORT - 2, PORT - 1), khe("B", PORT + 2, PORT + 8, PORT + 9)];
type Ban = { khe: Khe; p: ReturnType<typeof Bun.spawn>; song: boolean };
let ban: Ban | null = null; // bản đang phục vụ
let nhuong: Ban | null = null; // bản cũ đang trả lời nốt, còn giữ khe của nó
const log = (m: string) => console.log(`${now()} [giám sát] ${m}`);

function chay(k: Khe): Ban {
  const p = Bun.spawn([process.execPath, "server.ts"], {
    cwd: import.meta.dir, env: { ...E, ...k.env, GIAM_SAT: "1" }, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    ipc: (m: any) => { if (m?.t === "update" && ban?.p === p) capNhat(m.tree).catch((e) => log(`cập nhật lỗi: ${e?.message ?? e}`)); },
  });
  const b: Ban = { khe: k, p, song: true };
  children.add(p);
  log(`chạy bản ${k.ten} (cổng ${k.port}, pid ${p.pid})`);
  p.exited.then((code) => {
    b.song = false;
    children.delete(p);
    log(`bản ${k.ten} (pid ${p.pid}) thoát mã ${code}`);
    if (ban === b && !lifecycle.exiting) setTimeout(() => { if (ban === b) phucVu(chay(k)); }, 1000);
  });
  return b;
}
async function khoe(b: Ban) {
  const han = Date.now() + KHOE_MS;
  while (b.song && Date.now() < han) {
    const r = await fetch(`http://127.0.0.1:${b.khe.port}/`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (r?.status === 200) return true;
    await Bun.sleep(250);
  }
  return false;
}
function phucVu(b: Ban) {
  ban = b;
  khoe(b).then((ok) => { if (ok && ban === b) b.p.send({ t: "active" }); else if (b.song) { log(`bản ${b.khe.ten} không trả lời, dừng`); b.p.kill(); } });
}

const git = async (...a: string[]) => {
  const r = await run(["git", "-C", import.meta.dir, ...a], { quiet: true });
  if (r.code !== 0) throw new Error(`git ${a[0]} lỗi: ${r.out.trim().slice(-300)}`);
  return r.out.trim();
};
const TEP = import.meta.path, MA_TEP = readFileSync(TEP, "utf8");
let dangCapNhat = false;
async function capNhat(tree: string) {
  if (dangCapNhat || !ban) return;
  dangCapNhat = true;
  const cu = ban;
  let truoc = "", moi: Ban | null = null;
  try {
    if (nhuong?.song) { // cập nhật sát nhau: chờ khe trống
      log(`có mã mới, chờ bản ${nhuong.khe.ten} trả lời nốt (tối đa 90 giây)`);
      await Promise.race([nhuong.p.exited, Bun.sleep(90_000)]);
      if (nhuong.song) { nhuong.p.kill(); await nhuong.p.exited; }
    }
    truoc = await git("rev-parse", "HEAD");
    await git("checkout", "-q", "--force", "--detach", `origin/${E.TOOL_BRANCH ?? "main"}`);
    log(`mã mới: ${await git("log", "-1", "--format=%h %s")}`);
    moi = chay(KHE.find((k) => k !== cu.khe)!);
    if (!(await khoe(moi))) throw new Error("bản mới không trả lời được");
    if (readFileSync(TEP, "utf8") !== MA_TEP) { log("giam-sat.ts có mã mới, thoát để start.ps1 chạy lại"); return thoat(); } // bản mới đã chạy được
    await Bun.sleep(2000); // kubectl proxy của bản mới lên
    if (!moi.song) throw new Error("bản mới thoát ngay sau khi chạy");
    ban = moi;
    nhuong = cu;
    moi.p.send({ t: "active" });
    if (cu.song) cu.p.send({ t: "stop" });
    log(`đã chuyển sang bản ${moi.khe.ten}, bản ${cu.khe.ten} trả lời nốt rồi thoát`);
  } catch (e: any) {
    log(`KHÔNG cập nhật được, giữ bản đang chạy: ${e?.message ?? e}`);
    if (moi?.song) moi.p.kill();
    if (truoc) await git("checkout", "-q", "--force", "--detach", truoc).catch((e) => log(e.message));
    if (cu.song) cu.p.send({ t: "update-failed", tree });
  } finally { dangCapNhat = false; }
}

// ---------------- Cổng công khai ----------------
function noi(c: Socket) {
  const han = Date.now() + CHO_MS;
  let s: Socket | null = null;
  c.on("error", () => {});
  c.on("close", () => s?.destroy());
  const thu = () => {
    if (c.destroyed) return;
    const u = (s = connect({ host: "127.0.0.1", port: ban!.khe.port, noDelay: true }));
    let duoc = false;
    u.on("connect", () => { duoc = true; c.pipe(u); u.pipe(c); });
    u.on("error", () => {});
    u.on("close", () => { if (!duoc && Date.now() < han) setTimeout(thu, 200); else if (u.errored || !duoc) c.destroy(); else c.end(); });
  };
  thu();
}

function thoat(code = 0) {
  if (lifecycle.exiting) return;
  lifecycle.exiting = true;
  for (const p of children) { try { p.kill(); } catch {} }
  setTimeout(() => process.exit(code), 1000);
}
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => thoat());

phucVu(chay(KHE[0]));
const cong = createServer({ noDelay: true, pauseOnConnect: false }, noi);
cong.on("error", (e) => { log(`không mở được cổng ${PORT}: ${e.message}`); thoat(1); });
cong.listen(PORT, "127.0.0.1", () => log(`giữ cổng ${PORT}`)); // chỉ cloudflared trên máy này gọi vào
// Tunnel Cloudflare ra cicd.dmst.vn (token trong secrets.json của nền tảng). Bản xem trước không mở tunnel.
if (!PREVIEW) keepAlive("cloudflared", () => (secret("TUNNEL_TOKEN") ? [E.CLOUDFLARED ?? "D:/DMST/stg-deploy-work/bin/cloudflared.exe", "tunnel", "--no-autoupdate", "run"] : null), { TUNNEL_TOKEN: secret("TUNNEL_TOKEN") });
