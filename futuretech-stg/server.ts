// Trang CI/CD staging của FutureTech (KHCN-Thanh-Hoa/futuretech-cds): https://stg-deploy-futuretech.dmst.vn
// Staging: https://stg-futuretech.dmst.vn, namespace stg-futuretech trên cụm k3s staging chung (node sangd-stg-01).
// Dựng theo khuôn xang-dau-stg (HTPetro); khác: không có worker, máy nhận ảnh SANGD_STG_01, health /api/health.
//
// Chạy trên PC quản trị (Windows, Bun, Docker Desktop, kubectl + kubeconfig cụm staging qua Tailscale, SSH alias
// SANGD_STG_01 có `sudo -n k3s`, cloudflared), KHÔNG chạy trong cụm. Dự án không dùng registry: ảnh dựng trên PC rồi nạp
// thẳng vào containerd của node sangd-stg-01 (`docker save | ssh SANGD_STG_01 sudo k3s ctr -n k8s.io images import -`),
// Deployment dùng imagePullPolicy: Never nên pod api/web chỉ chạy trên sangd-stg-01. Cùng cách với infra/k8s/README.md của kho.
//
//   CI  Mỗi push vào nhánh trong AUTO_CHECK_BRANCHES (mặc định main) tự chạy Kiểm tra (kiem-tra.ts) trong container dùng
//       một lần: npm ci; api: lint, format, typecheck, build, migration + seed trên Postgres 18 sạch (2 lần);
//       web: oxlint, build. Dev cũng bấm "Chạy kiểm tra" cho nhánh/commit bất kỳ.
//   CD  Commit đầu nhánh DEPLOY_BRANCH (main) qua kiểm tra thì tự Build & deploy (tắt: AUTO_DEPLOY=0):
//         1. dựng ảnh futuretech-api (apps/api/Dockerfile), futuretech-web (infra/web.Dockerfile) từ mã của commit
//            (`git archive <sha>` giải nén ra thư mục tạm, không lấy tệp chưa commit/bí mật PC; dựng từ thư mục để
//            <Dockerfile>.dockerignore có hiệu lực), thẻ stg-<7 ký tự sha>, nạp vào containerd của SANGD_STG_01;
//         2. `kubectl set image` Deployment api (initContainer migrate chạy `prisma migrate deploy && prisma db seed`, rồi
//            api, cùng ảnh) → chờ rollout; Deployment web → chờ rollout. Không lành thì `rollout undo` cả hai (migration đã
//            chạy KHÔNG được hoàn tác); kiểm SITE/api/health;
//         3. dọn ảnh cũ trên SANGD_STG_01, giữ KEEP_TAGS thẻ mới nhất + thẻ đang chạy (để Đổi bản/quay lui).
//       "Đổi bản": chạy lại một thẻ còn ảnh trên SANGD_STG_01 (quay lui).
//   Báo nhóm Nhắn tin DNSO một tin kết quả mỗi lượt triển khai (nếu secrets.json có DNSO_API_KEY/DNSO_THAY_MAT/DNSO_NHOM_ID).
//
// Manifest gốc (namespace, Deployment api/web/redis, StatefulSet postgres, Ingress) và Secret app-secrets tạo tay:
// infra/k8s/staging + infra/k8s/README.md trong kho futuretech-cds. Trang này chỉ đổi ảnh/annotation trên các đối tượng đã có.
//
// Không có gói phụ thuộc, chỉ API có sẵn của Bun. Cài đặt/khởi động: start.ps1. Mã chạy thẳng từ clone dmst-cicd ở
// WORK_DIR/cicd theo origin/main; khi thư mục futuretech-stg trên origin/main đổi, trang tự thoát lúc rảnh để start.ps1 lấy
// mã mới và chạy lại. Sửa trang = commit + push main của dmst-cicd.
//
// Thư mục làm việc WORK_DIR (mặc định D:/DMST/futuretech-stg-work, ngoài repo):
//   secrets.json   { DEPLOY_PASSWORD, SESSION_SECRET, TUNNEL_TOKEN, DNSO_API_KEY, DNSO_THAY_MAT, DNSO_NHOM_ID }  (chỉ user Windows đọc)
//   cicd/          clone dmst-cicd theo origin/main (start.ps1 quản lý)
//   repo/          clone trần kho futuretech-cds (chỉ fetch + git archive)
//   ctx/           thư mục tạm chứa mã của commit khi dựng ảnh (xoá sau mỗi lượt)
//   jobs/, checks/ log từng lượt; builds.json thẻ đã dựng; lich-su-trien-khai.log
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { pageHtml } from "./ui";
import { kubectlLogs } from "../platform/adapters/logs";
import { diemBao } from "../platform/bao-nhom";
import { chanTreo } from "../platform/chan-treo";
import { newCheck, runCheck, type CheckRun } from "./kiem-tra";

const asset = (f: string) => readFileSync(join(import.meta.dir, f));
const STATIC: Record<string, [Buffer, string]> = {
  // Giao diện dùng chung bộ CSS với stg-deploy (cùng repo dmst-cicd), thêm vài dòng riêng ở futuretech.css.
  "/app.css": [Buffer.concat([readFileSync(join(import.meta.dir, "..", "stg-deploy", "app.css")), Buffer.from("\n"), asset("futuretech.css"), Buffer.from("\n"), readFileSync(join(import.meta.dir, "..", "platform", "web", "logview.css"))]), "text/css; charset=utf-8"],
  "/app.js": [asset("app.js"), "text/javascript; charset=utf-8"],
  "/logview.js": [readFileSync(join(import.meta.dir, "..", "platform", "web", "logview.js")), "text/javascript; charset=utf-8"],
  "/logo.svg": [asset("logo.svg"), "image/svg+xml"],
};

const E = process.env;
const PORT = Number(E.PORT ?? 8108);
const WORK = E.WORK_DIR ?? "D:/DMST/futuretech-stg-work";
const REPO_URL = E.REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/futuretech-cds.git";
const GH_REPO = "KHCN-Thanh-Hoa/futuretech-cds";
const DEPLOY_BRANCH = E.DEPLOY_BRANCH ?? "main";
const AUTO_DEPLOY = (E.AUTO_DEPLOY ?? "1") !== "0";
const AUTO_CHECK_BRANCHES = (E.AUTO_CHECK_BRANCHES ?? DEPLOY_BRANCH).split(",").map((s) => s.trim()).filter(Boolean);
const KUBECONFIG = E.KUBECONFIG_FUTURETECH ?? "C:/Users/Admin/.kube/tmdt-staging.yaml";
const NS = E.NAMESPACE ?? "stg-futuretech";
const SSH_HOST = E.SSH_HOST ?? "SANGD_STG_01"; // máy chạy pod api/web (containerd nhận ảnh)
const NODE = E.NODE_NAME ?? "sangd-stg-01";
const KEEP_TAGS = Number(E.KEEP_TAGS ?? 6);    // số thẻ giữ lại trên SANGD_STG_01 (ngoài thẻ đang chạy)
const SITE = E.SITE ?? "https://stg-futuretech.dmst.vn";
const HEALTH_PATH = "/api/health";  // data: {"status":"ok","database":"up","redis":"up"} khi api nối được CSDL
const HEALTH_TEXT = '"database":"up"';
const CLOUDFLARED = E.CLOUDFLARED ?? join(WORK, "bin", "cloudflared.exe");
const PUBLIC_HOST = E.PUBLIC_HOST ?? "stg-deploy-futuretech.dmst.vn";
const SESSION_HOURS = 12, COOKIE = "ftstg";
const ANN = "dmst-cicd"; // tiền tố annotation trên đối tượng k8s

mkdirSync(join(WORK, "jobs"), { recursive: true });
const SECRETS_FILE = join(WORK, "secrets.json");
const secrets: Record<string, string> = existsSync(SECRETS_FILE) ? JSON.parse(readFileSync(SECRETS_FILE, "utf8")) : {};
if (!secrets.DEPLOY_PASSWORD) secrets.DEPLOY_PASSWORD = randomBytes(12).toString("base64url");
if (!secrets.SESSION_SECRET) secrets.SESSION_SECRET = randomBytes(32).toString("hex");
writeFileSync(SECRETS_FILE, JSON.stringify(secrets, null, 2));
const DEPLOY_PASSWORD = E.DEPLOY_PASSWORD ?? secrets.DEPLOY_PASSWORD;
const SESSION_SECRET = secrets.SESSION_SECRET;

// Ảnh dựng từ kho, tên ngắn như trong infra/k8s/staging/app.yaml
// tuyChon: thẻ dựng từ commit cũ (trước d871507) không có ảnh này, vẫn được coi là đủ để Đổi bản.
const IMAGES: { key: string; repo: string; dockerfile: string; tuyChon?: boolean }[] = [
  { key: "api", repo: E.IMG_API ?? "futuretech-api", dockerfile: "apps/api/Dockerfile" },
  { key: "web", repo: E.IMG_WEB ?? "futuretech-web", dockerfile: "infra/web.Dockerfile" },
  { key: "website", repo: E.IMG_WEBSITE ?? "futuretech-website", dockerfile: "infra/website.Dockerfile", tuyChon: true },
];
const SERVICES = [
  { key: "api", label: "API", note: "NestJS · Deployment api, initContainer migrate chạy migration + seed · việc nền (JOBS_ENABLED) · PVC storage", restart: true, ref: "deploy/api", container: "api" },
  { key: "web", label: "Web", note: "nginx: ứng dụng quản lý ở /app, chuyển /api sang api, còn lại sang website · Deployment web", restart: true, ref: "deploy/web", container: "web" },
  { key: "website", label: "Website", note: "Next.js: website công khai · Deployment website (k8s/website.yaml)", restart: true, ref: "deploy/website", container: "website" },
  { key: "postgres", label: "PostgreSQL 18", note: "StatefulSet postgres, PVC data-postgres-0", restart: false, ref: "sts/postgres", container: "postgres" },
  { key: "redis", label: "Redis", note: "Bộ đếm rate limit / nhập sai mật khẩu, không PVC", restart: true, ref: "deploy/redis", container: "redis" },
];
const tagFor = (sha: string) => "stg-" + sha.slice(0, 7);
const imgRef = (repo: string, tag: string) => `${repo}:${tag}`;
const ctrRef = (repo: string, tag: string) => `docker.io/library/${repo}:${tag}`; // tên ảnh trong containerd

// ---------------- Tiến trình con ----------------
// Dừng job (nút "Dừng"): mỗi job build/deploy chạy trong một ngữ cảnh JobCtl (AsyncLocalStorage); mọi tiến trình con
// job đó mở (docker, kubectl, git) được ghi lại để giết khi dừng. Sau khi dừng, lệnh mới trong job ném lỗi ngay, trừ lệnh
// dọn dẹp ({ cleanup: true }, vd. trả app về 1 bản sau khi làm lại CSDL).
type JobCtl = { procs: Set<ReturnType<typeof Bun.spawn>>; stopped: string | null; onStop: (msg: string) => void };
const jobCtx = new AsyncLocalStorage<JobCtl>();
function guard(cleanup = false) {
  const c = jobCtx.getStore();
  if (c?.stopped && !cleanup) throw new Error(c.stopped);
}
function track<T extends ReturnType<typeof Bun.spawn>>(p: T): T {
  const c = jobCtx.getStore();
  if (c) { c.procs.add(p); p.exited.finally(() => c.procs.delete(p)); }
  return p;
}
type RunOpts = { cwd?: string; env?: Record<string, string>; onLine?: (l: string) => void; quiet?: boolean; stdin?: ReadableStream<Uint8Array> | Blob | null; cleanup?: boolean };
async function run(cmd: string[], o: RunOpts = {}): Promise<{ code: number; out: string }> {
  guard(o.cleanup);
  const p = track(Bun.spawn(cmd, { cwd: o.cwd, env: { ...E, KUBECONFIG, ...o.env }, stdin: (o.stdin as any) ?? "ignore", stdout: "pipe", stderr: "pipe" }));
  const quaHan = chanTreo(cmd, p);
  let out = "";
  const pump = async (s: ReadableStream<Uint8Array>) => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of s) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.search(/\r?\n/)) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(buf[i] === "\r" ? i + 2 : i + 1);
        if (out.length < 400_000) out += line + "\n";
        o.onLine?.(line);
      }
    }
    if (buf) { out += buf; o.onLine?.(buf); }
  };
  await Promise.all([pump(p.stdout), pump(p.stderr)]);
  const code = await p.exited, lyDo = quaHan();
  return lyDo ? { code: code || 1, out: `${out}${lyDo}\n` } : { code, out };
}
async function must(cmd: string[], o: RunOpts = {}) {
  const r = await run(cmd, o);
  if (r.code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} lỗi (mã ${r.code}): ${r.out.trim().split("\n").slice(-3).join(" | ")}`);
  return r.out;
}
const kc = (args: string[], o: RunOpts = {}) => run(["kubectl", "-n", NS, ...args], o);
const kcMust = (args: string[], o: RunOpts = {}) => must(["kubectl", "-n", NS, ...args], o);

// Ống dẫn a | b, trả lỗi của bên nào hỏng
async function pipe(a: string[], b: string[], log: (l: string) => void) {
  guard();
  const pa = track(Bun.spawn(a, { stdout: "pipe", stderr: "pipe" }));
  const r = await run(b, { stdin: pa.stdout, onLine: log });
  const ca = await pa.exited;
  if (ca !== 0) throw new Error(`${a.slice(0, 2).join(" ")} lỗi (mã ${ca}): ${(await new Response(pa.stderr).text()).trim().slice(-300)}`);
  if (r.code !== 0) throw new Error(`${b.slice(0, 2).join(" ")} lỗi (mã ${r.code}): ${r.out.trim().split("\n").slice(-3).join(" | ")}`);
}

// Giữ sống cloudflared (tunnel ra PUBLIC_HOST). Khi trang tự thoát để cập nhật mã thì dừng hẳn.
const children = new Set<ReturnType<typeof Bun.spawn>>();
let exiting = false;
function keepAlive(name: string, cmd: () => string[] | null, env: Record<string, string> = {}) {
  const start = () => {
    if (exiting) return;
    const c = cmd();
    if (!c) return console.log(`[${name}] bỏ qua (thiếu cấu hình)`);
    const p = Bun.spawn(c, { env: { ...E, ...env }, stdout: "ignore", stderr: "pipe" });
    children.add(p);
    console.log(`[${name}] chạy pid ${p.pid}`);
    (async () => { let n = 0; for await (const ch of p.stderr) { if (n++ < 50) process.stdout.write(`[${name}] ${new TextDecoder().decode(ch)}`); } })();
    p.exited.then((code) => {
      children.delete(p);
      if (exiting) return;
      console.log(`[${name}] thoát mã ${code}, chạy lại sau 5 giây`); setTimeout(start, 5000);
    });
  };
  start();
}
keepAlive("cloudflared", () => (secrets.TUNNEL_TOKEN && existsSync(CLOUDFLARED) ? [CLOUDFLARED, "tunnel", "--no-autoupdate", "run"] : null), { TUNNEL_TOKEN: secrets.TUNNEL_TOKEN ?? "" });

// ---------------- Git (clone riêng trong WORK) ----------------
const REPO = join(WORK, "repo");
const git = (args: string[], o: RunOpts = {}) => must(["git", "-C", REPO, ...args], o);
let repoReady: Promise<void> | null = null;
function ensureRepo(log?: (l: string) => void) {
  repoReady ??= (async () => {
    // git archive áp core.autocrlf: Git for Windows mặc định true → entrypoint.sh/SQL ra CRLF. Ghim false trong kho.
    if (existsSync(join(REPO, "HEAD"))) { await git(["config", "core.autocrlf", "false"]); return; }
    log?.(`Clone ${REPO_URL} (lần đầu, không checkout)…`);
    await must(["git", "-c", "core.autocrlf=false", "clone", "--bare", REPO_URL, REPO], { onLine: log });
    await git(["config", "core.autocrlf", "false"]);
    await git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    await git(["fetch", "-q", "--prune", "origin"]);
  })().catch((e) => { repoReady = null; throw e; });
  return repoReady;
}
let lastFetch = 0;
let fetching: Promise<void> | null = null;
function fetchRepo(force = false): Promise<void> {
  if (fetching) return fetching.then(() => (force ? fetchRepo(true) : undefined));
  if (!force && Date.now() - lastFetch < 30_000) return Promise.resolve();
  fetching = git(["fetch", "-q", "--prune", "origin"]).then(() => { lastFetch = Date.now(); }).finally(() => { fetching = null; });
  return fetching;
}
async function resolveRef(ref: string) {
  await ensureRepo();
  await fetchRepo();
  const rev = /^[0-9a-f]{7,40}$/.test(ref) ? ref : `origin/${ref}`;
  const sha = await resolveSha(rev);
  if (!sha) return null;
  return { sha, subject: (await subjectOf(sha)) ?? "" };
}
async function branches() {
  await ensureRepo();
  await fetchRepo();
  const out = await git(["for-each-ref", "--sort=-committerdate", "--count=40", "--format=%(refname:short)%1f%(committerdate:iso-strict)%1f%(objectname:short)%1f%(subject)", "refs/remotes/origin"]);
  return out.trim().split("\n").filter(Boolean).map((l) => {
    const [ref, date, sha, subject] = l.split("\x1f");
    return { name: ref.replace(/^origin\//, ""), date, sha, subject };
  }).filter((b) => b.name !== "HEAD" && b.name !== "origin");
}
const subjectOf = async (rev: string) => (await run(["git", "-C", REPO, "log", "-1", "--format=%s", rev], { quiet: true })).out.trim() || null;
const resolveSha = async (rev: string | null) =>
  rev ? (await run(["git", "-C", REPO, "rev-parse", "--verify", "-q", `${rev}^{commit}`], { quiet: true })).out.trim() || null : null;
const hasPath = async (sha: string, path: string) => (await run(["git", "-C", REPO, "cat-file", "-e", `${sha}:${path}`], { quiet: true })).code === 0;

// ---------------- Tự cập nhật mã của trang ----------------
const TOOL_BRANCH = E.TOOL_BRANCH ?? "main";
const toolGit = (args: string[]) => run(["git", "-C", import.meta.dir, ...args], { quiet: true })
  .then((r) => (r.code === 0 ? r : { code: r.code, out: "" }), () => ({ code: 1, out: "" }));
const TOOL_PATH = (await toolGit(["rev-parse", "--show-prefix"])).out.trim().replace(/\/$/, "");
const treeOf = async (rev: string) => (await toolGit(["rev-parse", `${rev}:${TOOL_PATH}`, `${rev}:stg-deploy/app.css`])).out.trim();
const RUNNING_TREE = TOOL_PATH ? await treeOf("HEAD") : "";
if (RUNNING_TREE) console.log(`Mã trang: ${RUNNING_TREE.split("\n")[0].slice(0, 10)} (${import.meta.dir})`);
else console.log(`⚠ ${import.meta.dir} không nằm trong git, không tự cập nhật mã trang.`);
let restartPending = false;
const busyJobs = () => [...jobs, ...checks].filter((j) => j.status === "queued" || j.status === "running").length;
function exitForUpdate() {
  if (exiting) return;
  exiting = true;
  console.log(`${new Date().toISOString()} dmst-cicd origin/${TOOL_BRANCH} có mã trang mới, thoát để start.ps1 cập nhật và chạy lại.`);
  for (const p of children) { try { p.kill(); } catch {} }
  setTimeout(() => process.exit(0), 1000);
}
let lastToolFetch = 0;
async function codeStale(): Promise<boolean> {
  if (restartPending) return true;
  if (!RUNNING_TREE) return false;
  if (Date.now() - lastToolFetch > 30_000) { if ((await toolGit(["fetch", "-q", "--prune", "origin"])).code === 0) lastToolFetch = Date.now(); }
  const remote = await treeOf(`origin/${TOOL_BRANCH}`);
  if (!remote || remote === RUNNING_TREE) return false;
  restartPending = true;
  if (!busyJobs()) exitForUpdate();
  else console.log(`${new Date().toISOString()} mã trang mới, chờ ${busyJobs()} việc xong rồi khởi động lại.`);
  return true;
}
const STALE_MSG = "Trang vừa có mã mới (repo dmst-cicd), đang khởi động lại để dùng mã mới. Bấm lại sau khoảng 30 giây.";

// ---------------- Thẻ đã dựng, lịch sử triển khai ----------------
type Build = { tag: string; sha: string; subject: string; luc: string; by: string };
const BUILDS_FILE = join(WORK, "builds.json");
let builds: Build[] = [];
try { builds = JSON.parse(readFileSync(BUILDS_FILE, "utf8")); } catch {}
function saveBuild(b: Build) {
  builds = [b, ...builds.filter((x) => x.tag !== b.tag)].slice(0, 40);
  writeFileSync(BUILDS_FILE, JSON.stringify(builds, null, 1));
}
// Thẻ chưa có trong builds (vd. dựng tay theo infra/k8s/README.md): suy commit từ thẻ stg-<sha7>
async function buildOf(tag: string): Promise<Build | null> {
  const b = builds.find((x) => x.tag === tag);
  if (b) return b;
  const m = tag.match(/^stg-([0-9a-f]{7})$/);
  if (!m) return null;
  await ensureRepo();
  const sha = await resolveSha(m[1]);
  return sha ? { tag, sha, subject: (await subjectOf(sha)) ?? "", luc: "", by: "" } : null;
}
const HIST_FILE = join(WORK, "lich-su-trien-khai.log"); // mỗi dòng: ISO \t thẻ \t người
function readHist() {
  try {
    return readFileSync(HIST_FILE, "utf8").trim().split("\n").filter(Boolean).reverse().slice(0, 30).map((l) => {
      const [luc, the, ...nguoi] = l.split("\t");
      const b = builds.find((x) => x.tag === the);
      return { luc, the, nguoi: nguoi.join(" "), subject: b?.subject ?? null, sha: b?.sha ?? null };
    });
  } catch { return []; }
}

// ---------------- Cụm staging ----------------
type Cum = {
  ok: boolean; error: string | null; tag: string | null; webTag: string | null; workerTag: string | null; sha: string | null; subject: string | null; by: string | null; at: string | null;
  services: { key: string; label: string; note: string; restart: boolean; pods: { name: string; phase: string; ready: boolean; restarts: number; status: string; image: string; node: string; age: string }[] }[];
  health: { ok: boolean; code: number; text: string } | null; luc: string;
};
const tagOfImage = (img?: string) => (img && img.includes(":") ? img.split(":").pop()! : null);
const checkHealth = () => fetch(SITE + HEALTH_PATH, { signal: AbortSignal.timeout(8000) })
  .then(async (x) => { const text = (await x.text()).slice(0, 200); return { ok: x.ok && text.includes(HEALTH_TEXT), code: x.status, text }; },
    (e) => ({ ok: false, code: 0, text: String(e?.message ?? e) }));
// Một lượt kubectl lấy toàn bộ trạng thái, đệm 8 giây (trình duyệt hỏi 5 giây/lần)
let cumCache: { at: number; p: Promise<Cum> } | null = null;
function cumStaging(force = false): Promise<Cum> {
  if (!force && cumCache && Date.now() - cumCache.at < 8000) return cumCache.p;
  const p = (async (): Promise<Cum> => {
    const [r, rp, health] = await Promise.all([
      kc(["get", "deploy/api", "deploy/web", "-o", "json"], { quiet: true }),
      kc(["get", "pods", "-o", "json"], { quiet: true }),
      checkHealth(),
    ]);
    for (const x of [r, rp]) if (x.code !== 0) throw new Error(`kubectl lỗi (Tailscale/kubeconfig trên PC?): ${x.out.trim().split("\n").slice(-2).join(" ")}`);
    const items: any[] = [...(JSON.parse(r.out).items ?? []), ...(JSON.parse(rp.out).items ?? [])];
    const api = items.find((x) => x.kind === "Deployment" && x.metadata.name === "api");
    const web = items.find((x) => x.kind === "Deployment" && x.metadata.name === "web");
    const da = api?.metadata?.annotations ?? {};
    const tag = tagOfImage(api?.spec?.template?.spec?.containers?.find((c: any) => c.name === "api")?.image);
    const webTag = tagOfImage(web?.spec?.template?.spec?.containers?.find((c: any) => c.name === "web")?.image);
    const workerTag = null; // không có worker: giữ trường cho app.js dùng chung khuôn xang-dau-stg
    const pods = items.filter((x) => x.kind === "Pod");
    const podInfo = (p: any) => {
      const cs = p.status?.containerStatuses ?? [];
      const waiting = cs.map((c: any) => c.state?.waiting?.reason).find(Boolean) ?? (p.status?.initContainerStatuses ?? []).map((c: any) => c.state?.waiting?.reason || (c.state?.running ? "Init (migrate)" : "")).find(Boolean);
      const ready = cs.length > 0 && cs.every((c: any) => c.ready);
      const ageS = (Date.now() - Date.parse(p.metadata.creationTimestamp)) / 1000;
      return {
        name: p.metadata.name, phase: p.metadata.deletionTimestamp ? "Terminating" : p.status?.phase ?? "?", ready,
        restarts: cs.reduce((n: number, c: any) => n + (c.restartCount ?? 0), 0),
        status: p.metadata.deletionTimestamp ? "Terminating" : waiting ?? (ready ? "Ready" : p.status?.phase ?? "?"),
        image: tagOfImage(cs[0]?.image ?? p.spec?.containers?.[0]?.image) ?? "", node: p.spec?.nodeName ?? "",
        age: ageS < 3600 ? `${Math.round(ageS / 60)} phút` : ageS < 86400 ? `${Math.round(ageS / 3600)} giờ` : `${Math.round(ageS / 86400)} ngày`,
      };
    };
    const sha = da[`${ANN}/sha`] ?? null;
    return {
      ok: true, error: null, tag, webTag, workerTag, sha, subject: sha ? await subjectOf(sha) : (builds.find((b) => b.tag === tag)?.subject ?? null),
      by: da[`${ANN}/by`] ?? null, at: da[`${ANN}/at`] ?? null,
      services: SERVICES.map(({ ref, container, ...s }) => ({ ...s, pods: pods.filter((p) => p.metadata.labels?.app === s.key).map(podInfo) })),
      health, luc: new Date().toISOString(),
    };
  })().catch((e) => ({ ok: false, error: String(e?.message ?? e), tag: null, webTag: null, workerTag: null, sha: null, subject: null, by: null, at: null, services: [], health: null, luc: new Date().toISOString() }));
  cumCache = { at: Date.now(), p };
  return p;
}

// ---------------- Ảnh trên máy staging (containerd của SANGD_STG_01) ----------------
const ssh = (cmd: string, o: RunOpts = {}) => run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", SSH_HOST, cmd], o);
const CTR = "sudo -n k3s ctr -n k8s.io images";
let nodeCache: { at: number; p: Promise<Set<string>> } | null = null;
// Tên mọi ảnh trên máy (đệm 30 giây)
function nodeImages(force = false): Promise<Set<string>> {
  if (!force && nodeCache && Date.now() - nodeCache.at < 30_000) return nodeCache.p;
  const p = (async () => {
    const r = await ssh(`${CTR} ls -q`, { quiet: true });
    if (r.code !== 0) throw new Error(`Không đọc được ảnh trên ${SSH_HOST} (ssh/Tailscale?): ${r.out.trim().split("\n").slice(-2).join(" ")}`);
    return new Set(r.out.split("\n").map((l) => l.trim()));
  })();
  p.catch(() => { if (nodeCache?.p === p) nodeCache = null; });
  nodeCache = { at: Date.now(), p };
  return p;
}
// Thẻ có đủ ảnh bắt buộc (api + web) trên máy
async function nodeTags(force = false): Promise<Set<string>> {
  const names = await nodeImages(force);
  const tags = new Set<string>();
  for (const n of names) {
    const m = n.match(new RegExp(`^docker\\.io/library/${IMAGES[0].repo}:(stg-[0-9a-f]{7})$`));
    if (m && IMAGES.every((i) => i.tuyChon || names.has(ctrRef(i.repo, m[1])))) tags.add(m[1]);
  }
  return tags;
}
// Ảnh cần dựng cho một commit: bỏ ảnh tuỳ chọn mà commit không có Dockerfile
async function imagesOf(sha: string) {
  const co = await Promise.all(IMAGES.map((i) => (i.tuyChon ? hasPath(sha, i.dockerfile) : true)));
  return IMAGES.filter((_, n) => co[n]);
}

// ---------------- Báo nhóm Nhắn tin DNSO ----------------
// Nhóm nhận tin: link nhóm dán trên cicd.dmst.vn (platform/bao-nhom.ts, khoá futuretech/staging); chưa dán thì dùng secrets.json.
const DNSO = diemBao("futuretech/staging", {
  url: (E.DNSO_URL ?? secrets.DNSO_URL ?? "https://dmst.dnso.vn").replace(/\/+$/, ""),
  key: E.DNSO_API_KEY ?? secrets.DNSO_API_KEY ?? "",
  thayMat: E.DNSO_THAY_MAT ?? secrets.DNSO_THAY_MAT ?? "",
  nhom: E.DNSO_NHOM_ID ?? secrets.DNSO_NHOM_ID ?? "",
  duAn: "FutureTech",
  moiTruong: "staging",
});
const thoiLuong = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60);
  return m ? `${m} phút ${s % 60} giây` : `${s} giây`;
};
async function dnsoPost(than: unknown, log: (l: string) => void) {
  let cuoi = "";
  for (let lan = 1; lan <= 3; lan++) {
    let ma = 0, text = "";
    try {
      const r = await fetch(`${DNSO.url}/api/v1/nhan-tin/nhom/${encodeURIComponent(DNSO.nhom)}/thong-bao`, {
        method: "POST",
        headers: { Authorization: `Bearer ${DNSO.key}`, "X-Thay-Mat": DNSO.thayMat, "Content-Type": "application/json" },
        body: JSON.stringify(than), signal: AbortSignal.timeout(20_000),
      });
      ma = r.status; text = await r.text();
    } catch (e: any) { text = String(e?.message ?? e); }
    if (ma >= 200 && ma < 300) { log(`Báo nhóm DNSO: HTTP ${ma}.`); return; }
    let loi = text.slice(0, 300);
    try { loi = JSON.parse(text).loi ?? loi; } catch {}
    cuoi = `HTTP ${ma || "lỗi mạng"}: ${loi}`;
    if (ma >= 400 && ma < 500) break;
    if (lan < 3) await Bun.sleep(lan * 3000);
  }
  log(`⚠ Báo nhóm DNSO không thành công (${cuoi}), bỏ qua.`);
}
async function dnsoCommits(tu: string | null, den: string | null) {
  if (!den) return {};
  const range = tu ? [`${tu}..${den}`] : ["-1", den];
  const out = (await run(["git", "-C", REPO, "log", "--no-merges", "-n", "200", "--format=%an%x1f%s", ...range], { quiet: true })).out;
  const da = new Set<string>();
  const commits = out.split("\n").filter(Boolean)
    .map((l) => { const [tacGia, tieuDe] = l.split("\x1f"); return tieuDe ? { ma: "", tieuDe: tieuDe.trim(), tacGia } : null; })
    .filter((c): c is { ma: string; tieuDe: string; tacGia: string } => !!c && !da.has(c.tieuDe) && !!da.add(c.tieuDe));
  return commits.length ? { commits: commits.slice(0, 15), tongCommit: commits.length } : {};
}
async function baoKetThuc(j: Job, log: (l: string) => void) {
  try {
    if (!j.deploy || !j.bao) return;
    if (!DNSO.key || !DNSO.thayMat || !DNSO.nhom) return;
    const ok = j.status === "ok";
    await dnsoPost({
      trangThai: ok ? "success" : "failure",
      tieuDe: ok ? `Staging ${DNSO.duAn} đã cập nhật bản mới, mời mọi người vào kiểm tra`
        : `Cập nhật staging ${DNSO.duAn} thất bại: vẫn chạy bản cũ, đội kỹ thuật đang xử lý`,
      tacGia: j.user,
      thoiLuong: thoiLuong(Date.parse(j.ended ?? new Date().toISOString()) - Date.parse(j.started!)),
      khoaGop: `${DNSO.duAn}|${DNSO.moiTruong}|${j.bao.den ?? j.tag}|${j.id}`,
      lienKet: SITE + "/",
      ...(ok ? {} : { noiDung: `Chi tiết cho đội kỹ thuật (phiên bản ${j.tag}): ${(j.error ?? "").slice(0, 400)}` }),
      ...(await dnsoCommits(j.bao.tu, j.bao.den)),
    }, log);
  } catch (e: any) { log(`⚠ Báo nhóm DNSO lỗi: ${e?.message ?? e}`); }
}

// ---------------- Hàng đợi build/deploy ----------------
type Job = {
  id: string; kind: "build" | "deploy"; user: string; ref: string; sha?: string; subject?: string; tag?: string;
  deploy: boolean; bypass?: boolean; auto?: boolean;
  status: "queued" | "running" | "ok" | "failed";
  created: string; started?: string; ended?: string; error?: string;
  bao?: { tu: string | null; den: string | null };
  stoppedBy?: string;
  log: string[];
};
const jobs: Job[] = [];
const jobCtls = new Map<string, JobCtl>();
let queue: Promise<void> = Promise.resolve();
const jobFile = (j: Job) => join(WORK, "jobs", `${j.id}.log`);
function jobLog(j: Job, line: string) {
  const l = line.replace(/\x1b\[[0-9;]*m/g, "");
  j.log.push(l);
  if (j.log.length > 20_000) j.log.splice(0, 5_000);
  try { appendFileSync(jobFile(j), l + "\n"); } catch {}
}
function enqueue(j: Job, work: (j: Job, log: (l: string) => void) => Promise<void>) {
  jobs.unshift(j);
  jobs.splice(30);
  let stopNow: (msg: string) => void = () => {};
  const stopP = new Promise<never>((_, rej) => (stopNow = (msg) => rej(new Error(msg))));
  stopP.catch(() => {});
  const ctl: JobCtl = { procs: new Set(), stopped: null, onStop: (msg) => stopNow(msg) };
  jobCtls.set(j.id, ctl);
  queue = queue.then(async () => {
    const log = (l: string) => jobLog(j, l);
    if (ctl.stopped) {
      j.status = "failed"; j.error = ctl.stopped; j.ended = new Date().toISOString();
      log("✘ " + j.error + " (trước khi chạy)");
      jobCtls.delete(j.id);
      if (restartPending && !busyJobs()) exitForUpdate();
      return;
    }
    j.status = "running"; j.started = new Date().toISOString();
    // Đua với stopP: bấm Dừng thì hàng đợi đi tiếp ngay cả khi bước đang chạy không phải tiến trình con (fetch, chờ).
    try { await jobCtx.run(ctl, () => Promise.race([work(j, log), stopP])); j.status = "ok"; log("✔ Xong."); }
    catch (e: any) { j.status = "failed"; j.error = ctl.stopped ?? String(e?.message ?? e); log("✘ " + j.error); }
    jobCtls.delete(j.id);
    j.ended = new Date().toISOString();
    cumCache = null;
    await baoKetThuc(j, log);
    console.log(`${j.ended} job ${j.id} ${j.kind} ${j.status} (${j.user})`);
    if (restartPending && !busyJobs()) exitForUpdate();
  });
}
try { const fs = readdirSync(join(WORK, "jobs")).sort(); for (const f of fs.slice(0, Math.max(0, fs.length - 200))) rmSync(join(WORK, "jobs", f)); } catch {}

const quietBuild = (log: (l: string) => void) => (l: string) => { if (!/^#\d+ (sha256|extracting|transferring)|^#\d+ \d+\.\d+ (Downloading|Extracting)/.test(l)) log(l); };

// Dựng ảnh api + web của commit trên PC rồi nạp vào containerd của SANGD_STG_01. Máy đã có đủ thì bỏ qua.
// Mã của commit được giải nén (`git archive | tar -x`) ra WORK/ctx rồi `docker build -f <Dockerfile> <thư mục>`, đúng như
// runbook của kho: docker CLI chọn <Dockerfile>.dockerignore (apps/api/Dockerfile.dockerignore, infra/web.Dockerfile.dockerignore),
// điều mà ngữ cảnh tar qua stdin không bảo đảm.
const CTX = join(WORK, "ctx");
async function buildImages(sha: string, user: string, log: (l: string) => void) {
  const tag = tagFor(sha);
  const images = await imagesOf(sha);
  const duAnh = async () => { const names = await nodeImages(true); return images.every((i) => names.has(ctrRef(i.repo, tag))); };
  if (await duAnh()) { log(`${SSH_HOST} đã có ảnh ${tag} (${images.map((i) => i.key).join(" + ")}), bỏ qua dựng.`); return; }
  const label = ["--label", `org.opencontainers.image.revision=${sha}`, "--label", `vn.dmst.cicd.by=${user}`];
  const refs = images.map((i) => imgRef(i.repo, tag));
  const ctx = join(CTX, tag);
  try {
    for (const i of images) {
      const ref = imgRef(i.repo, tag);
      if ((await run(["docker", "image", "inspect", ref], { quiet: true })).code === 0) { log(`PC đã có ${ref}, bỏ qua dựng.`); continue; }
      if (!existsSync(join(ctx, i.dockerfile))) {
        rmSync(ctx, { recursive: true, force: true });
        mkdirSync(ctx, { recursive: true });
        log(`Giải nén mã commit ${sha.slice(0, 7)} ra ${ctx}`);
        await pipe(["git", "-C", REPO, "archive", "--format=tar", sha], ["tar", "-x", "-f", "-", "-C", ctx], log);
      }
      log(""); log(`══ Dựng ${ref} (${i.dockerfile})`);
      const t0 = Date.now();
      for (let lan = 1; ; lan++) {
        try {
          await must(["docker", "build", "--progress=plain", "-f", join(ctx, i.dockerfile), "-t", ref, ...label, ctx], { onLine: quietBuild(log) });
          break;
        } catch (e: any) { if (lan === 2) throw e; log(`⚠ Dựng lỗi (${e.message}), thử lại một lần…`); }
      }
      log(`Dựng xong sau ${Math.round((Date.now() - t0) / 1000)} giây.`);
      if (i.key === "web") {
        // Git Bash đổi /api thành C:/Program Files/Git/api: chặn bundle hỏng (ảnh nginx của kho để giao diện dưới /usr/share/nginx/html, từ d871507 là thư mục con app/)
        const leak = await run(["docker", "run", "--rm", "--entrypoint", "sh", ref, "-c", "n=$(find /usr/share/nginx/html -name '*.js' | wc -l); [ $n -gt 0 ] || { echo 'không thấy tệp .js nào'; exit 3; }; grep -rl 'Program Files' /usr/share/nginx/html || true"], { quiet: true });
        if (leak.code !== 0) throw new Error(`Không kiểm được bundle web (mã ${leak.code}): ${leak.out.trim().slice(-300)}`);
        if (leak.out.trim()) throw new Error(`Bundle web chứa đường dẫn Windows (Program Files): ${leak.out.trim()}`);
      }
    }
  } finally { rmSync(ctx, { recursive: true, force: true }); }
  log(""); log(`══ Nạp ${refs.join(", ")} vào containerd của ${SSH_HOST} (nén gzip qua ssh)`);
  const t0 = Date.now();
  guard();
  const save = track(Bun.spawn(["docker", "save", ...refs], { stdout: "pipe", stderr: "pipe" }));
  const r = await run(["ssh", "-o", "BatchMode=yes", SSH_HOST, `gunzip | ${CTR} import -`], { stdin: save.stdout.pipeThrough(new CompressionStream("gzip")), onLine: log });
  if ((await save.exited) !== 0) throw new Error(`docker save lỗi: ${(await new Response(save.stderr).text()).trim().slice(-300)}`);
  if (r.code !== 0) throw new Error(`Nạp ảnh vào ${SSH_HOST} lỗi (mã ${r.code}): ${r.out.trim().split("\n").slice(-3).join(" | ")}`);
  if (!(await duAnh())) throw new Error(`Đã nạp nhưng ${SSH_HOST} chưa thấy đủ ảnh ${tag}`);
  log(`Nạp xong sau ${Math.round((Date.now() - t0) / 1000)} giây.`);
  for (const ref of refs) await run(["docker", "image", "rm", ref], { quiet: true });
}

// Dọn ảnh cũ trên SANGD_STG_01: giữ KEEP_TAGS thẻ mới nhất (theo builds.json, thẻ không rõ coi là cũ nhất) + thẻ đang chạy.
async function donAnhCu(dangChay: string[], log: (l: string) => void) {
  const tags = [...(await nodeTags(true))];
  const luc = (t: string) => builds.find((b) => b.tag === t)?.luc ?? "";
  const giu = new Set([...tags.sort((a, b) => luc(b).localeCompare(luc(a))).slice(0, KEEP_TAGS), ...dangChay]);
  const xoa = tags.filter((t) => !giu.has(t));
  if (!xoa.length) return;
  log(`Dọn ảnh cũ trên ${SSH_HOST}: ${xoa.join(", ")}`);
  const names = await nodeImages();
  const anh = xoa.flatMap((t) => IMAGES.map((i) => ctrRef(i.repo, t))).filter((n) => names.has(n));
  const r = await ssh(`${CTR} rm ${anh.join(" ")}`, { cleanup: true, quiet: true });
  if (r.code !== 0) log(`⚠ Dọn ảnh cũ lỗi (bỏ qua): ${r.out.trim().split("\n").slice(-2).join(" ")}`);
  nodeCache = null;
}

async function buildJob(j: Job, log: (l: string) => void) {
  await ensureRepo(log);
  log("Lấy mã mới từ GitHub…");
  await fetchRepo(true);
  const sha = j.sha!;
  const ck = checkOf(sha);
  if (j.bypass) log(`⚠ BỎ QUA CHẶN (khẩn cấp, ${j.user}): CI ${ck?.status === "ok" ? "đã đạt" : "chưa đạt/chưa chạy"}.`);
  else if (ck?.status !== "ok") throw new Error(`Commit ${sha.slice(0, 7)} chưa qua kiểm tra (CI)`);
  if (ck?.status === "ok") log(`Kiểm tra (CI) đạt lúc ${ck.ended} (lượt ${ck.id}).`);
  for (const i of IMAGES.filter((x) => !x.tuyChon)) {
    if (!(await hasPath(sha, i.dockerfile)))
      throw new Error(`Commit ${sha.slice(0, 7)} không có ${i.dockerfile}`);
  }
  const tag = (j.tag = tagFor(sha));
  log(`Commit ${sha.slice(0, 7)}: ${j.subject}`);
  await buildImages(sha, j.user, log);
  saveBuild({ tag, sha, subject: j.subject ?? "", luc: new Date().toISOString(), by: j.user });
  if (!j.deploy) { log(`Chỉ build, không triển khai. Ảnh ${tag} đã nằm trên ${SSH_HOST}, dùng "Đổi bản" để chạy.`); return; }
  await trienKhai(j, builds.find((b) => b.tag === tag)!, log);
}

async function deployJob(j: Job, log: (l: string) => void) {
  await ensureRepo(log);
  await fetchRepo(true);
  const b = await buildOf(j.tag!);
  if (!b) throw new Error(`Không có thông tin thẻ ${j.tag}`);
  if (!(await nodeTags(true)).has(b.tag)) throw new Error(`${SSH_HOST} không còn đủ ảnh ${b.tag} (api + web), Build lại commit ${b.sha.slice(0, 7)}`);
  await trienKhai(j, b, log);
}

async function trienKhai(j: Job, b: Build, log: (l: string) => void) {
  const truoc = await cumStaging(true);
  if (!truoc.ok) throw new Error(truoc.error ?? "Không đọc được trạng thái cụm");
  j.bao = { tu: truoc.sha, den: b.sha };
  const api = imgRef(IMAGES[0].repo, b.tag), web = imgRef(IMAGES[1].repo, b.tag);
  log(""); log(`══ Triển khai ${b.tag} lên ${NS} (đang chạy: api ${truoc.tag ?? "?"}, web ${truoc.webTag ?? "?"})`);
  const now = new Date().toISOString();
  const by = j.user.replace(/[^\p{L}\p{N} ._()-]/gu, "");
  const undo = async () => {
    log("⚠ Quay lui Deployment đã đổi về bản trước…");
    for (const d of doi) await kc(["rollout", "undo", d], { onLine: log, cleanup: true });
    if (truoc.sha) await kc(["annotate", "--overwrite", "deploy/api", `${ANN}/sha=${truoc.sha}`], { cleanup: true });
  };

  const doi: string[] = []; // Deployment đã đổi ảnh, để quay lui

  // --- API (initContainer migrate chạy migration + seed trước khi api mới nhận truy cập) ---
  log(`══ Deployment api → ${api} (migrate + api)`);
  doi.push("deploy/api");
  await kcMust(["set", "image", "deploy/api", `migrate=${api}`, `api=${api}`]);
  await kcMust(["annotate", "--overwrite", "deploy/api", `${ANN}/sha=${b.sha}`, `${ANN}/by=${by}`, `${ANN}/at=${now}`]);
  cumCache = null;
  let ro = await kc(["rollout", "status", "deploy/api", "--timeout=420s"], { onLine: log });
  if (ro.code !== 0) {
    const mig = await kc(["logs", "deploy/api", "-c", "migrate", "--tail=40"], { quiet: true, cleanup: true });
    if (mig.out.trim()) { log("── log migrate (40 dòng cuối):"); for (const l of mig.out.trim().split("\n")) log(l); }
    await undo();
    throw new Error(`Rollout api ${b.tag} không lành sau 7 phút (migration hoặc api lỗi), đã rollout undo về ${truoc.tag}. Migration đã chạy (nếu có) KHÔNG được hoàn tác.`);
  }

  // --- Website (trước web: nginx của web chuyển trang gốc sang đây). Thẻ cũ không có ảnh website thì giữ nguyên bản đang chạy. ---
  if ((await nodeImages(true)).has(ctrRef(IMAGES[2].repo, b.tag))) {
    const website = imgRef(IMAGES[2].repo, b.tag);
    log(""); log(`══ Deployment website → ${website}`);
    doi.push("deploy/website");
    const si = await kc(["set", "image", "deploy/website", `website=${website}`], { onLine: log });
    if (si.code !== 0) { doi.pop(); await undo(); throw new Error(`Không đổi được Deployment website (chưa áp dụng futuretech-stg/k8s/website.yaml?), đã quay lui api về ${truoc.tag}.`); }
    ro = await kc(["rollout", "status", "deploy/website", "--timeout=180s"], { onLine: log });
    if (ro.code !== 0) { await undo(); throw new Error(`Rollout website ${b.tag} không lành sau 3 phút, đã rollout undo về ${truoc.tag}.`); }
  } else log("Thẻ này không có ảnh website (commit cũ), giữ nguyên Deployment website.");

  // --- Web ---
  log(""); log(`══ Deployment web → ${web}`);
  doi.push("deploy/web");
  await kcMust(["set", "image", "deploy/web", `web=${web}`]);
  ro = await kc(["rollout", "status", "deploy/web", "--timeout=180s"], { onLine: log });
  if (ro.code !== 0) { await undo(); throw new Error(`Rollout web ${b.tag} không lành sau 3 phút, đã rollout undo các Deployment về ${truoc.tag}.`); }

  let h = { ok: false, code: 0, text: "" };
  for (let lan = 0; lan < 6 && !h.ok; lan++) {
    if (lan) await Bun.sleep(5000);
    guard();
    h = await checkHealth();
  }
  if (!h.ok) throw new Error(`Đã đổi bản nhưng ${SITE}${HEALTH_PATH} không ok: ${h.code} ${h.text}`);
  log(`${SITE}${HEALTH_PATH}: ok.`);
  appendFileSync(HIST_FILE, `${now}\t${b.tag}\t${j.user}\n`);
  cumCache = null;
  await donAnhCu([b.tag, truoc.tag, truoc.webTag].filter((x): x is string => !!x), log).catch((e) => log(`⚠ Dọn ảnh cũ lỗi (bỏ qua): ${e.message}`));
}

// ---------------- Kiểm tra (CI) ----------------
const CHECK_DIR = join(WORK, "checks");
mkdirSync(CHECK_DIR, { recursive: true });
const checks: CheckRun[] = [];
try {
  const files = readdirSync(CHECK_DIR).filter((f) => f.endsWith(".json")).sort();
  for (const f of files.slice(0, Math.max(0, files.length - 200))) { rmSync(join(CHECK_DIR, f)); rmSync(join(CHECK_DIR, f.replace(/\.json$/, ".log")), { force: true }); }
  for (const f of files.slice(-200).reverse()) {
    const c: CheckRun = JSON.parse(readFileSync(join(CHECK_DIR, f), "utf8"));
    c.log = [];
    if (c.status === "queued" || c.status === "running") { c.status = "failed"; c.error = "Bị ngắt do trang khởi động lại, chạy lại kiểm tra"; c.ended ??= new Date().toISOString(); }
    checks.push(c);
  }
} catch (e: any) { console.error("Đọc kết quả kiểm tra cũ lỗi:", e.message); }
const saveCheck = (c: CheckRun) => { const { log, ...rest } = c; try { writeFileSync(join(CHECK_DIR, `${c.id}.json`), JSON.stringify(rest)); } catch {} };
const checkLogLines = (c: CheckRun) => {
  if (c.log.length) return c.log;
  try { return readFileSync(join(CHECK_DIR, `${c.id}.log`), "utf8").split("\n").filter(Boolean); } catch { return []; }
};
const checkOf = (sha: string) => checks.find((c) => c.sha === sha);
const checkSummary = ({ log, ...c }: CheckRun) => c;
let checkQueue: Promise<void> = Promise.resolve();
function enqueueCheck(c: CheckRun) {
  checks.unshift(c);
  saveCheck(c);
  checkQueue = checkQueue.then(async () => {
    if (c.superseded) {
      checks.splice(checks.indexOf(c), 1);
      rmSync(join(CHECK_DIR, `${c.id}.json`), { force: true });
      if (restartPending && !busyJobs()) exitForUpdate();
      return;
    }
    const log = (l: string) => {
      const x = l.replace(/\x1b\[[0-9;]*m/g, "");
      c.log.push(x);
      if (c.log.length > 40_000) c.log.splice(0, 10_000);
      try { appendFileSync(join(CHECK_DIR, `${c.id}.log`), x + "\n"); } catch {}
    };
    c.status = "running"; c.started = new Date().toISOString(); saveCheck(c);
    let t: Timer | null = null;
    const changed = () => { t ??= setTimeout(() => { t = null; saveCheck(c); }, 1000); };
    try { await runCheck(c, { run, repo: REPO, log, changed }); c.status = "ok"; log("✔ Kiểm tra đạt, có thể Build commit này."); }
    catch (e: any) { c.status = "failed"; c.error = String(e?.message ?? e); log("✘ " + c.error); }
    c.ended = new Date().toISOString();
    saveCheck(c);
    c.log = [];
    console.log(`${c.ended} kiểm tra ${c.id} ${c.sha.slice(0, 7)} ${c.status} (${c.user})`);
    await tuTrienKhai(c).catch((e) => console.error("Tự triển khai lỗi:", e.message));
    if (restartPending && !busyJobs()) exitForUpdate();
  });
}

// CD: lượt kiểm tra vừa đạt là commit ĐẦU nhánh triển khai, chưa chạy trên staging, chưa có job cho nó → Build & deploy.
async function tuTrienKhai(c: CheckRun) {
  if (!AUTO_DEPLOY || c.status !== "ok" || exiting) return;
  await fetchRepo(true);
  if ((await resolveSha(`origin/${DEPLOY_BRANCH}`)) !== c.sha) return;
  if (jobs.some((j) => j.sha === c.sha && j.status !== "failed")) return;
  const cum = await cumStaging(true);
  if (cum.tag === tagFor(c.sha)) return;
  const j: Job = { id: newId(), kind: "build", user: AUTO_USER, ref: DEPLOY_BRANCH, sha: c.sha, subject: c.subject, deploy: true, auto: true, status: "queued", created: new Date().toISOString(), log: [] };
  enqueue(j, buildJob);
  console.log(`${j.created} [${AUTO_USER}] build & deploy ${DEPLOY_BRANCH} @ ${c.sha.slice(0, 7)}`);
}

// ---------------- Phiên đăng nhập ----------------
const sign = (data: string) => createHmac("sha256", SESSION_SECRET).update(data).digest("base64url");
function makeSession(name: string) {
  const data = Buffer.from(JSON.stringify({ n: name, e: Date.now() + SESSION_HOURS * 3600_000 })).toString("base64url");
  return `${data}.${sign(data)}`;
}
function readSession(req: Request): string | null {
  const m = (req.headers.get("cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  const [data, sig] = m[1].split(".");
  if (!data || !sig) return null;
  const want = Buffer.from(sign(data)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const s = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    return s.e > Date.now() && typeof s.n === "string" ? s.n : null;
  } catch { return null; }
}
const sha256 = (s: string) => createHash("sha256").update(s).digest();
const passwordOk = (p: string) => timingSafeEqual(sha256(p), sha256(DEPLOY_PASSWORD));
const fails = new Map<string, { n: number; until: number }>();
const clientIp = (req: Request, srv: any) => req.headers.get("cf-connecting-ip") ?? srv.requestIP(req)?.address ?? "?";

// ---------------- HTTP ----------------
const SEC = {
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store",
};
const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status, headers: { ...SEC, "Content-Type": "application/json; charset=utf-8" } });
const html = (b: string, status = 200) => new Response(b, { status, headers: { ...SEC, "Content-Type": "text/html; charset=utf-8" } });
const redirect = (to: string, extra: Record<string, string> = {}) => new Response(null, { status: 303, headers: { ...SEC, Location: to, ...extra } });
const cookie = (v: string, maxAge: number) => `${COOKIE}=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
const TAG_OK = /^stg-[0-9a-f]{7}$/;
const REF_OK = /^(?!.*\.\.)(?!-)[A-Za-z0-9._\/-]{1,100}$/;
const NAME_OK = /^[\p{L}\p{N} ._-]{2,40}$/u;
const sameOrigin = (req: Request) => {
  try { return new URL(req.headers.get("origin") ?? "").host === req.headers.get("host"); } catch { return false; }
};
const newId = () => new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14) + "-" + randomBytes(2).toString("hex");
const AUTO_USER = "Tự động (push)";
const cfg = { deployBranch: DEPLOY_BRANCH, autoDeploy: AUTO_DEPLOY, autoCheck: AUTO_CHECK_BRANCHES, ns: NS, site: SITE, healthPath: HEALTH_PATH, repo: GH_REPO, node: NODE };

const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1", // chỉ cloudflared trên máy này gọi vào
  idleTimeout: 60,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/healthz") return new Response("ok");
    const st = STATIC[p];
    if (st) return new Response(st[0], { headers: { "Content-Type": st[1], "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" } });

    if (p === "/login" && req.method === "POST") {
      const ip = clientIp(req, srv);
      const f = fails.get(ip);
      if (f && f.n >= 8 && f.until > Date.now()) return html(pageHtml({ error: "Sai quá nhiều lần, thử lại sau 15 phút." }), 429);
      const form = await req.formData();
      const name = String(form.get("name") ?? "").trim();
      if (!NAME_OK.test(name)) return html(pageHtml({ error: "Tên 2–40 ký tự (chữ, số, khoảng trắng, . _ -).", name }), 400);
      if (!passwordOk(String(form.get("password") ?? ""))) {
        const cur = f && f.until > Date.now() ? f : { n: 0, until: Date.now() + 15 * 60_000 };
        cur.n++; fails.set(ip, cur);
        console.log(`${new Date().toISOString()} đăng nhập SAI "${name}" từ ${ip}`);
        return html(pageHtml({ error: "Sai mật khẩu.", name }), 401);
      }
      fails.delete(ip);
      console.log(`${new Date().toISOString()} đăng nhập "${name}" từ ${ip}`);
      return redirect("/", { "Set-Cookie": cookie(makeSession(name), SESSION_HOURS * 3600) });
    }
    if (p === "/logout" && req.method === "POST") return redirect("/", { "Set-Cookie": cookie("", 0) });

    const who = readSession(req);
    if (p === "/") return html(pageHtml(who ? { user: who, ...cfg } : {}));
    if (!p.startsWith("/api/")) return new Response("Không tìm thấy", { status: 404 });
    if (!who) return json({ error: "Chưa đăng nhập" }, 401);
    if (req.method === "POST" && !sameOrigin(req)) return json({ error: "Origin không hợp lệ" }, 403);

    try {
      if (req.method === "GET") {
        if (p === "/api/state") {
          return json({ user: who, now: new Date().toISOString(), ...cfg, cum: await cumStaging(), hist: readHist(),
            jobs: jobs.map(({ log, ...j }) => ({ ...j, lines: log.length })), checks: checks.slice(0, 15).map(checkSummary) });
        }
        if (p === "/api/branches") return json(await branches());
        if (p === "/api/tags") {
          // Thẻ còn đủ ảnh trên SANGD_STG_01 (Đổi bản), kèm thông tin build nếu trang đã dựng
          const [cum, tags] = await Promise.all([cumStaging(), nodeTags()]);
          const list = await Promise.all([...tags].map(async (t) => {
            const b = await buildOf(t);
            return { tag: t, sha: b?.sha ?? null, subject: b?.subject ?? null, created: b?.luc || null, by: b?.by ?? null, dangChay: t === cum.tag && t === cum.webTag };
          }));
          return json(list.sort((a, b) => (b.created ?? "").localeCompare(a.created ?? "")));
        }
        if (p === "/api/job") {
          const j = jobs.find((x) => x.id === url.searchParams.get("id"));
          if (!j) return json({ error: "Không có job" }, 404);
          const from = Math.max(0, Number(url.searchParams.get("from") ?? 0) | 0);
          const { log, ...rest } = j;
          return json({ ...rest, from, lines: log.slice(from), total: log.length });
        }
        if (p === "/api/check") {
          const ref = String(url.searchParams.get("ref") ?? "").trim();
          if (!REF_OK.test(ref)) return json({ error: "Nhánh/commit không hợp lệ" }, 400);
          const r = await resolveRef(ref);
          if (!r) return json({ error: `Không thấy ${ref} trên GitHub` }, 404);
          const c = checkOf(r.sha);
          return json({ ref, ...r, check: c ? checkSummary(c) : null });
        }
        if (p === "/api/checkrun") {
          const c = checks.find((x) => x.id === url.searchParams.get("id"));
          if (!c) return json({ error: "Không có lượt kiểm tra" }, 404);
          const from = Math.max(0, Number(url.searchParams.get("from") ?? 0) | 0);
          const lines = checkLogLines(c);
          return json({ ...checkSummary(c), from, lines: lines.slice(from, from + 5000), total: Math.min(lines.length, from + 5000) });
        }
        if (p === "/api/logs") {
          const s = SERVICES.find((x) => x.key === url.searchParams.get("svc"));
          if (!s) return json({ error: "Dịch vụ không hợp lệ" }, 400);
          // Tuỳ chọn số dòng, khoảng thời gian, pod, container: platform/adapters/logs.ts (trình xem /logview.js).
          // api: kèm log initContainer migrate (migration + seed của lần khởi động gần nhất) khi xem mặc định
          return json(await kubectlLogs(url.searchParams, { kubeconfig: KUBECONFIG, ns: NS, app: s.key, container: s.container, ref: s.ref, extraLog: s.key === "api" ? "migrate" : undefined }));
        }
        return json({ error: "Không tìm thấy" }, 404);
      }
      if (req.method !== "POST") return json({ error: "Không hỗ trợ" }, 405);
      const body: any = await req.json().catch(() => ({}));
      if ((p === "/api/build" || p === "/api/deploy" || p === "/api/check") && (await codeStale())) return json({ error: STALE_MSG }, 503);

      if (p === "/api/check") {
        const ref = String(body.ref ?? DEPLOY_BRANCH).trim();
        if (!REF_OK.test(ref)) return json({ error: "Nhánh/commit không hợp lệ" }, 400);
        await fetchRepo(true);
        const r = await resolveRef(ref);
        if (!r) return json({ error: `Không thấy ${ref} trên GitHub` }, 404);
        const cur = checkOf(r.sha);
        if (cur?.superseded) cur.superseded = false;
        if (cur && cur.status !== "failed") return json({ ok: true, id: cur.id, sha: r.sha, reused: true });
        if (checks.filter((c) => c.status === "queued" || c.status === "running").length >= 3) return json({ error: "Đã có 3 lượt kiểm tra đang chờ, đợi bớt" }, 429);
        const c = newCheck({ id: newId(), sha: r.sha, ref, subject: r.subject, user: who });
        enqueueCheck(c);
        console.log(`${c.created} [${who}] kiểm tra ${ref} @ ${r.sha.slice(0, 7)}`);
        return json({ ok: true, id: c.id, sha: r.sha });
      }
      if (p === "/api/build") {
        const ref = String(body.ref ?? DEPLOY_BRANCH).trim();
        if (!REF_OK.test(ref)) return json({ error: "Nhánh/commit không hợp lệ" }, 400);
        if (busyJobs() >= 5) return json({ error: "Hàng đợi đã có 5 việc, đợi bớt" }, 429);
        await fetchRepo(true);
        const r = await resolveRef(ref);
        if (!r) return json({ error: `Không thấy ${ref} trên GitHub` }, 404);
        if (body.sha && !r.sha.startsWith(String(body.sha))) return json({ error: `${ref} vừa có commit mới (${r.sha.slice(0, 7)}), kiểm tra lại trước khi Build` }, 409);
        const bypass = body.bypass === true;
        if (!bypass && checkOf(r.sha)?.status !== "ok") return json({ error: `Commit ${r.sha.slice(0, 7)} chưa qua kiểm tra (CI). Bấm "Chạy kiểm tra" trước.` }, 409);
        const j: Job = { id: newId(), kind: "build", user: who, ref, sha: r.sha, subject: r.subject, deploy: body.deploy !== false, bypass, status: "queued", created: new Date().toISOString(), log: [] };
        enqueue(j, buildJob);
        console.log(`${j.created} [${who}] build ${ref} @ ${r.sha.slice(0, 7)}${j.deploy ? "" : " (chỉ build)"}${bypass ? " (BỎ QUA CHẶN)" : ""}`);
        return json({ ok: true, id: j.id });
      }
      if (p === "/api/deploy") {
        const tag = String(body.tag ?? "").trim();
        if (!TAG_OK.test(tag)) return json({ error: "Thẻ ảnh không hợp lệ" }, 400);
        if (!(await nodeTags(true)).has(tag)) return json({ error: `${SSH_HOST} không còn đủ ảnh ${tag}` }, 404);
        const b = await buildOf(tag);
        if (!b) return json({ error: `Không suy được commit của thẻ ${tag}` }, 404);
        const j: Job = { id: newId(), kind: "deploy", user: who, ref: tag, tag, sha: b.sha, subject: b.subject, deploy: true, status: "queued", created: new Date().toISOString(), log: [] };
        enqueue(j, deployJob);
        console.log(`${j.created} [${who}] đổi bản ${tag}`);
        return json({ ok: true, id: j.id });
      }
      if (p === "/api/stop") {
        const j = jobs.find((x) => x.id === String(body.id ?? ""));
        if (!j) return json({ error: "Không có job" }, 404);
        const ctl = jobCtls.get(j.id);
        if (!ctl || (j.status !== "queued" && j.status !== "running")) return json({ error: "Job đã kết thúc" }, 409);
        if (ctl.stopped) return json({ ok: true, already: true });
        const msg = `Đã dừng bởi ${who}`;
        ctl.stopped = msg;
        j.stoppedBy = who;
        if (j.status === "running") {
          jobLog(j, "");
          jobLog(j, `■ ${who} bấm Dừng: giết ${ctl.procs.size} tiến trình đang chạy (docker/kubectl/git).`);
          if (j.deploy) jobLog(j, "⚠ Staging có thể đang dở (api/web khác bản nhau). Kiểm tra trạng thái cụm, cần thì Build lại hoặc Đổi bản.");
          for (const pr of ctl.procs) { try { pr.kill(); } catch {} }
          ctl.onStop(msg);
        }
        cumCache = null;
        console.log(`${new Date().toISOString()} [${who}] dừng job ${j.id} (${j.status})`);
        return json({ ok: true });
      }
      if (p === "/api/restart") {
        const s = SERVICES.find((x) => x.key === body.svc && x.restart);
        if (!s) return json({ error: "Dịch vụ không khởi động lại được từ trang này" }, 400);
        if (busyJobs()) return json({ error: "Đang có việc build/triển khai, đợi xong rồi khởi động lại" }, 409);
        await kcMust(["rollout", "restart", s.ref], { quiet: true });
        console.log(`${new Date().toISOString()} [${who}] restart ${s.key}`);
        cumCache = null;
        return json({ ok: true });
      }
      return json({ error: "Không tìm thấy" }, 404);
    } catch (e: any) {
      console.error(e);
      return json({ error: String(e?.message ?? e) }, 500);
    }
  },
});
console.log(`futuretech-stg chạy http://127.0.0.1:${server.port} (WORK_DIR ${WORK}, ns ${NS}, ảnh → ${SSH_HOST}, tự triển khai ${AUTO_DEPLOY ? DEPLOY_BRANCH : "TẮT"})`);
ensureRepo((l) => console.log(l)).catch((e) => console.error("Chuẩn bị repo lỗi:", e.message));
setInterval(() => { codeStale().catch((e) => console.error("Kiểm tra mã trang lỗi:", e.message)); }, 120_000);

// ---------------- Tự chạy Kiểm tra (CI) khi có push ----------------
// Mỗi AUTO_CHECK_SEC giây fetch kho; nhánh trong AUTO_CHECK_BRANCHES có commit đầu mới thì xếp một lượt kiểm tra.
// Đầu nhánh đã thấy lưu ở WORK/auto-check.json; lần đầu (chưa có tệp) chỉ ghi mốc. Lượt tự động cũ còn chờ của cùng
// nhánh bị bỏ khi có commit mới hơn. Kiểm tra đạt ở nhánh DEPLOY_BRANCH thì tuTrienKhai() xếp Build & deploy.
const AUTO_CHECK_SEC = Number(E.AUTO_CHECK_SEC ?? 60);
const AUTO_FILE = join(WORK, "auto-check.json");
let autoHeads: Record<string, string> | null = null;
try { autoHeads = JSON.parse(readFileSync(AUTO_FILE, "utf8")); } catch {}
let autoBusy = false;
async function autoCheck() {
  if (autoBusy || exiting) return;
  autoBusy = true;
  try {
    if (await codeStale()) return;
    await ensureRepo();
    await fetchRepo(true);
    const heads: Record<string, { sha: string; subject: string }> = {};
    for (const name of AUTO_CHECK_BRANCHES) {
      const sha = await resolveSha(`origin/${name}`);
      if (sha) heads[name] = { sha, subject: (await subjectOf(sha)) ?? "" };
    }
    if (autoHeads) {
      for (const [name, h] of Object.entries(heads)) {
        if (autoHeads[name] === h.sha) continue;
        const cur = checkOf(h.sha);
        if (cur) { if (cur.status === "ok") await tuTrienKhai(cur); continue; }
        for (const old of checks) if (old.auto && old.ref === name && old.status === "queued") old.superseded = true;
        const c = newCheck({ id: newId(), sha: h.sha, ref: name, subject: h.subject, user: AUTO_USER });
        c.auto = true;
        enqueueCheck(c);
        console.log(`${c.created} [${AUTO_USER}] kiểm tra ${name} @ ${h.sha.slice(0, 7)}`);
      }
    } else console.log(`Tự kiểm tra khi push: ghi mốc ${Object.keys(heads).join(", ")} (lần đầu, không kiểm tra).`);
    autoHeads = Object.fromEntries(Object.entries(heads).map(([n, h]) => [n, h.sha]));
    writeFileSync(AUTO_FILE, JSON.stringify(autoHeads, null, 1));
  } catch (e: any) {
    console.error("Tự kiểm tra khi push lỗi:", e.message);
  } finally { autoBusy = false; }
}
if (AUTO_CHECK_SEC > 0) { setTimeout(autoCheck, 10_000); setInterval(autoCheck, AUTO_CHECK_SEC * 1000); }
