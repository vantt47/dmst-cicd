// Adapter `k8s-ctr` (ql-thuy-san staging trên cụm k3s staging chung, cùng cách với thuy-san-stg/server.ts): dự án KHÔNG dùng
// registry. Ảnh dựng trên PC rồi nạp thẳng vào containerd của node chạy pod (`docker save | ssh <máy> sudo -n k3s ctr -n
// k8s.io images import -`), Deployment dùng imagePullPolicy: Never.
//   Build: dựng mọi ảnh trong cfg.images từ Dockerfile của commit (ngữ cảnh `git archive <sha>`), thẻ stg-<sha7>, nạp vào
//          máy; máy đã có đủ ảnh của thẻ thì bỏ qua.
//   Triển khai: lần lượt từng Deployment trong cfg.rollout (`kubectl set image` mọi container của nó → chờ rollout). Một
//          bước không lành thì `rollout undo` mọi Deployment đã đổi. Migration CSDL do initContainer của chính Deployment
//          chạy (không hoàn tác khi quay lui). Xong kiểm <site><healthPath>, dọn ảnh cũ trên máy (giữ keepTags thẻ).
//   Đổi bản: chạy lại một thẻ còn đủ ảnh trên máy (quay lui).
// Manifest gốc nằm ở deploy/k8s/ của kho dự án; adapter chỉ đổi ảnh/annotation trên các đối tượng đã có.
// Đọc trạng thái bằng `kubectl get -o json` (không cần cổng kubectl proxy riêng); thao tác ghi luôn đi qua act() nên bản xem
// trước (PREVIEW) chỉ ghi lệnh ra log.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { act, must, pipe, run, PREVIEW, type Log, type RunOpts } from "../lib";
import type { Repo } from "../repo";
import { busyJobs, checkOf, type Job } from "../queue";
import type { EnvAdapter } from "./types";
import { kubectlLogs } from "./logs";

export type K8sCtrCfg = {
  kind: "k8s-ctr";
  kubeconfig: string;
  ns: string;
  sshHost: string;          // máy nhận ảnh (alias SSH trên PC), vd. DMST_03
  node: string;             // tên node k8s tương ứng (chỉ để hiển thị)
  site: string; healthPath: string; healthText?: string; // trang staging, đường kiểm tra, chuỗi phải có trong thân
  // webBundle: chặn bundle chứa "Program Files" (tìm mọi tệp dưới webRoot, mặc định thư mục của nginx).
  // dirContext: dựng từ mã commit giải nén ra thư mục (không qua tar stdin) để <Dockerfile>.dockerignore chắc chắn có hiệu lực.
  // tuyChon: commit cũ không có Dockerfile này (FutureTech website, từ d871507) vẫn dựng/Đổi bản được; Deployment dùng ảnh đó giữ nguyên.
  images: { key: string; repo: string; dockerfile: string; webBundle?: boolean; webRoot?: string; dirContext?: boolean; tuyChon?: boolean }[];
  // Thứ tự đổi ảnh khi triển khai: Deployment + container → khoá ảnh (images.key)
  rollout: { deploy: string; containers: Record<string, string>; timeoutSec: number }[];
  services: { key: string; label: string; note: string; ref: string; container: string; restart?: boolean; extraLog?: string }[];
  keepTags: number;
  requireCi: boolean;
  annPrefix?: string;       // tiền tố annotation (mặc định dmst-cicd, trùng trang riêng thuy-san-stg)
  shaOn?: string;           // Deployment giữ annotation sha/by/at (mặc định rollout[0].deploy)
};

type Build = { tag: string; sha: string; subject: string; luc: string; by: string };
type Pod = { name: string; phase: string; ready: boolean; restarts: number; status: string; image: string; node: string; age: string };
type Cum = {
  ok: boolean; error: string | null; tag: string | null; tags: Record<string, string | null>; sha: string | null; subject: string | null; by: string | null; at: string | null;
  services: { key: string; label: string; note: string; restart: boolean; pods: Pod[] }[];
  health: { ok: boolean; code: number; text: string } | null; luc: string;
};
const tagOfImage = (img?: string) => (img && img.includes(":") ? img.split(":").pop()! : null);
const quietBuild = (log: Log) => (l: string) => { if (!/^#\d+ (sha256|extracting|transferring)|^#\d+ \d+\.\d+ (Downloading|Extracting)/.test(l)) log(l); };
const CTR = "sudo -n k3s ctr -n k8s.io images";
const ctrRef = (repo: string, tag: string) => `docker.io/library/${repo}:${tag}`;

export class K8sCtrAdapter implements EnvAdapter {
  kind = "k8s-ctr";
  services: { key: string; label: string; defaultBuild: boolean }[];
  wholeRelease = true;
  private ANN: string;
  private SHA_ON: string;
  private envId: string;
  private BUILDS: string;
  private HIST: string;
  private CTX: string;
  private builds: Build[] = [];
  private cumCache: { at: number; p: Promise<Cum> } | null = null;
  private nodeCache: { at: number; p: Promise<Set<string>> } | null = null;

  constructor(public project: string, public cfg: K8sCtrCfg, public repo: Repo, root: string) {
    // Một lượt Build/Đổi bản áp cả bản phát hành: "service" của nền tảng = các ảnh
    this.services = cfg.images.map((i) => ({ key: i.key, label: i.key, defaultBuild: true }));
    this.ANN = cfg.annPrefix ?? "dmst-cicd";
    this.SHA_ON = cfg.shaOn ?? cfg.rollout[0].deploy;
    this.envId = basename(root);
    mkdirSync(root, { recursive: true });
    this.BUILDS = join(root, "builds.json");
    this.HIST = join(root, "lich-su-trien-khai.log");
    this.CTX = join(root, "ctx");
    try { this.builds = JSON.parse(readFileSync(this.BUILDS, "utf8")); } catch {}
  }
  start() {}
  private tagFor = (sha: string) => "stg-" + sha.slice(0, 7);
  private img = (key: string, tag: string) => `${this.cfg.images.find((i) => i.key === key)!.repo}:${tag}`;

  // ---------------- Kubernetes, SSH ----------------
  private kc = (args: string[], o: RunOpts = {}) => run(["kubectl", "--kubeconfig", this.cfg.kubeconfig, "-n", this.cfg.ns, ...args], o);
  private kcMust = (args: string[], o: RunOpts = {}) => must(["kubectl", "--kubeconfig", this.cfg.kubeconfig, "-n", this.cfg.ns, ...args], o);
  private kw = (log: Log, what: string, args: string[], o: RunOpts = {}) =>
    act(log, what, () => this.kcMust(args, o), [["kubectl", "-n", this.cfg.ns, ...args]]);
  private sshCmd = (cmd: string) => ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", this.cfg.sshHost, cmd];

  // Tên mọi ảnh trên máy (đệm 30 giây)
  private nodeImages(force = false): Promise<Set<string>> {
    if (!force && this.nodeCache && Date.now() - this.nodeCache.at < 30_000) return this.nodeCache.p;
    const p = (async () => {
      const r = await run(this.sshCmd(`${CTR} ls -q`), { quiet: true });
      if (r.code !== 0) throw new Error(`Không đọc được ảnh trên ${this.cfg.sshHost} (ssh/Tailscale?): ${r.out.trim().split("\n").slice(-2).join(" ")}`);
      return new Set(r.out.split("\n").map((l) => l.trim()));
    })();
    p.catch(() => { if (this.nodeCache?.p === p) this.nodeCache = null; });
    this.nodeCache = { at: Date.now(), p };
    return p;
  }
  // Thẻ có đủ ảnh bắt buộc trên máy
  private async nodeTags(force = false): Promise<Set<string>> {
    const names = await this.nodeImages(force);
    const first = this.cfg.images[0].repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tags = new Set<string>();
    for (const n of names) {
      const m = n.match(new RegExp(`^docker\\.io/library/${first}:(stg-[0-9a-f]{7})$`));
      if (m && this.cfg.images.every((i) => i.tuyChon || names.has(ctrRef(i.repo, m[1])))) tags.add(m[1]);
    }
    return tags;
  }
  // Ảnh cần dựng cho một commit: bỏ ảnh tuỳ chọn mà commit không có Dockerfile
  private async imagesOf(sha: string) {
    const co = await Promise.all(this.cfg.images.map((i) => (i.tuyChon ? this.hasPath(sha, i.dockerfile) : true)));
    return this.cfg.images.filter((_, n) => co[n]);
  }

  // ---------------- Thẻ đã dựng ----------------
  private saveBuild(b: Build) {
    this.builds = [b, ...this.builds.filter((x) => x.tag !== b.tag)].slice(0, 40);
    writeFileSync(this.BUILDS, JSON.stringify(this.builds, null, 1));
  }
  private subjectOf = async (sha: string) => {
    const r = await run(["git", "-C", this.repo.dir, "log", "-1", "--format=%s", sha], { quiet: true });
    return r.code === 0 ? r.out.trim() || null : null;
  };
  private hasPath = async (sha: string, path: string) => (await run(["git", "-C", this.repo.dir, "cat-file", "-e", `${sha}:${path}`], { quiet: true })).code === 0;
  // Thẻ chưa có trong builds (vd. dựng tay hoặc ở trang riêng): suy commit từ thẻ stg-<sha7>
  private async buildOf(tag: string): Promise<Build | null> {
    const b = this.builds.find((x) => x.tag === tag);
    if (b) return b;
    const m = tag.match(/^stg-([0-9a-f]{7})$/);
    if (!m) return null;
    await this.repo.ensure();
    const sha = await this.repo.resolveSha(m[1]);
    return sha ? { tag, sha, subject: (await this.subjectOf(sha)) ?? "", luc: "", by: "" } : null;
  }

  // ---------------- Trạng thái cụm (đệm 8 giây) ----------------
  private health = () => fetch(this.cfg.site + this.cfg.healthPath, { signal: AbortSignal.timeout(8000) })
    .then(async (x) => { const text = (await x.text()).slice(0, 200); return { ok: x.ok && (!this.cfg.healthText || text.includes(this.cfg.healthText)), code: x.status, text }; },
      (e) => ({ ok: false, code: 0, text: String(e?.message ?? e) }));
  private cum(force = false): Promise<Cum> {
    if (!force && this.cumCache && Date.now() - this.cumCache.at < 8000) return this.cumCache.p;
    const A = this.ANN;
    const p = (async (): Promise<Cum> => {
      const [r, rp, health] = await Promise.all([
        this.kc(["get", ...this.cfg.rollout.map((x) => `deploy/${x.deploy}`), "-o", "json"], { quiet: true }),
        this.kc(["get", "pods", "-o", "json"], { quiet: true }),
        this.health(),
      ]);
      for (const x of [r, rp]) if (x.code !== 0) throw new Error(`kubectl lỗi (Tailscale/kubeconfig trên PC?): ${x.out.trim().split("\n").slice(-2).join(" ")}`);
      const deps: any[] = JSON.parse(r.out).items ?? [];
      const pods: any[] = JSON.parse(rp.out).items ?? [];
      // Thẻ đang chạy của từng ảnh (đọc ở container đầu tiên dùng ảnh đó)
      const tags: Record<string, string | null> = {};
      for (const i of this.cfg.images) {
        const ro = this.cfg.rollout.find((x) => Object.values(x.containers).includes(i.key));
        const cname = ro && Object.entries(ro.containers).find(([, k]) => k === i.key)![0];
        const d = ro && deps.find((x) => x.metadata.name === ro.deploy);
        const c = d && [...(d.spec.template.spec.containers ?? []), ...(d.spec.template.spec.initContainers ?? [])].find((x: any) => x.name === cname);
        tags[i.key] = tagOfImage(c?.image);
      }
      const tag = tags[this.cfg.images[0].key];
      const da = deps.find((x) => x.metadata.name === this.SHA_ON)?.metadata?.annotations ?? {};
      const podInfo = (p: any): Pod => {
        const cs = p.status?.containerStatuses ?? [];
        const waiting = cs.map((c: any) => c.state?.waiting?.reason).find(Boolean) ?? (p.status?.initContainerStatuses ?? []).map((c: any) => c.state?.waiting?.reason || (c.state?.running ? `Init (${c.name})` : "")).find(Boolean);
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
      const sha = da[`${A}/sha`] ?? null;
      return {
        ok: true, error: null, tag, tags, sha, subject: (sha ? await this.subjectOf(sha) : null) ?? this.builds.find((b) => b.tag === tag)?.subject ?? null,
        by: da[`${A}/by`] ?? null, at: da[`${A}/at`] ?? null,
        services: this.cfg.services.map((s) => ({ key: s.key, label: s.label, note: s.note, restart: !!s.restart, pods: pods.filter((p) => p.metadata.labels?.app === s.key).map(podInfo) })),
        health, luc: new Date().toISOString(),
      };
    })().catch((e) => ({ ok: false, error: String(e?.message ?? e), tag: null, tags: {}, sha: null, subject: null, by: null, at: null, services: [], health: null, luc: new Date().toISOString() }));
    this.cumCache = { at: Date.now(), p };
    return p;
  }

  // ---------------- Lịch sử triển khai (mỗi dòng: ISO \t thẻ \t người) ----------------
  private readHist() {
    if (!existsSync(this.HIST)) return [];
    return readFileSync(this.HIST, "utf8").trim().split("\n").filter(Boolean).reverse().slice(0, 30).map((l) => {
      const [luc, the, ...nguoi] = l.split("\t");
      const b = this.builds.find((x) => x.tag === the);
      return { luc, the, nguoi: nguoi.join(" "), subject: b?.subject ?? null, sha: b?.sha ?? null };
    });
  }

  // ---------------- EnvAdapter ----------------
  async state() {
    return { cum: await this.cum(), hist: this.readHist(), ns: this.cfg.ns, site: this.cfg.site, healthPath: this.cfg.healthPath, node: this.cfg.node, sshHost: this.cfg.sshHost, images: this.cfg.images.map((i) => i.key) };
  }
  async currentSha() { const m = await this.cum(); return m.ok ? (m.tag?.match(/^stg-([0-9a-f]{7})$/)?.[1] ?? null) : null; }
  async summary() {
    const m = await this.cum();
    if (!m.ok) return { ok: false, text: m.error ?? "Không đọc được cụm" };
    if (!m.health?.ok) return { ok: false, text: `${this.cfg.site}${this.cfg.healthPath} không ok (${m.health?.code ?? 0})` };
    const bad = m.services.filter((s) => !s.pods.length || s.pods.some((p) => /CrashLoop|Err|BackOff|Failed/i.test(p.status)));
    if (bad.length) return { ok: false, text: `Lỗi: ${bad.map((s) => s.label).join(", ")}` };
    return { ok: true, text: `Đang chạy ${m.tag ?? "?"}${m.by ? ` · ${m.by}` : ""}` };
  }
  async history() { return this.readHist(); }
  // Thẻ còn đủ ảnh trên máy (Đổi bản)
  async tags(_svc: string) {
    const [m, tags] = await Promise.all([this.cum(), this.nodeTags()]);
    const list = await Promise.all([...tags].map(async (t) => {
      const b = await this.buildOf(t);
      return { tag: t, sha: b?.sha ?? null, subject: b?.subject ?? null, created: b?.luc || null, by: b?.by ?? null, dangChay: this.cfg.images.every((i) => i.tuyChon || m.tags[i.key] === t) };
    }));
    return list.sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));
  }
  async logs(q: URLSearchParams) {
    const s = this.cfg.services.find((x) => x.key === q.get("svc"));
    if (!s) throw new Error("Service không hợp lệ");
    return kubectlLogs(q, { kubeconfig: this.cfg.kubeconfig, ns: this.cfg.ns, app: s.key, container: s.container, ref: s.ref, extraLog: s.extraLog });
  }
  async restart(key: string, who: string) {
    const s = this.cfg.services.find((x) => x.key === key && x.restart);
    if (!s) throw new Error("Service này không khởi động lại được từ trang");
    if (busyJobs(this.project, this.envId)) throw new Error("Đang có việc build/triển khai, đợi xong rồi khởi động lại");
    await this.kw(() => {}, `rollout restart ${s.ref}`, ["rollout", "restart", s.ref], { quiet: true });
    console.log(`${new Date().toISOString()} [${who}] ${PREVIEW ? "[THỬ] " : ""}restart ${this.project}/${this.envId} ${s.key}`);
    this.cumCache = null;
  }

  // ---------------- Build ----------------
  private async buildImages(sha: string, user: string, log: Log) {
    const tag = this.tagFor(sha);
    const images = await this.imagesOf(sha);
    const duAnh = async () => { const names = await this.nodeImages(true); return images.every((i) => names.has(ctrRef(i.repo, tag))); };
    if (await duAnh()) { log(`${this.cfg.sshHost} đã có đủ ảnh ${tag} (${images.map((i) => i.key).join(" + ")}), bỏ qua dựng.`); return; }
    const label = ["--label", `org.opencontainers.image.revision=${sha}`, "--label", `vn.dmst.cicd.by=${user}`];
    const refs = images.map((i) => this.img(i.key, tag));
    for (const i of images) {
      const ref = this.img(i.key, tag);
      if ((await run(["docker", "image", "inspect", ref], { quiet: true })).code === 0) { log(`PC đã có ${ref}, bỏ qua dựng.`); continue; }
      log(""); log(`══ Dựng ${ref} (${i.dockerfile})`);
      const archive = ["git", "-C", this.repo.dir, "archive", "--format=tar", sha];
      const ctx = join(this.CTX, tag);
      const cmd = i.dirContext
        ? ["docker", "build", "--progress=plain", "-f", join(ctx, i.dockerfile), "-t", ref, ...label, ctx]
        : ["docker", "build", "--progress=plain", "-f", i.dockerfile, "-t", ref, ...label, "-"];
      const t0 = Date.now();
      await act(log, `Build ${ref}`, async () => {
        try {
          if (i.dirContext) {
            rmSync(ctx, { recursive: true, force: true });
            mkdirSync(ctx, { recursive: true });
            await pipe(archive, ["tar", "-x", "-f", "-", "-C", ctx.replace(/\\/g, "/")], log); // GNU tar hiểu \f, \t trong đường dẫn là ký tự đặc biệt
          }
          for (let lan = 1; ; lan++) {
            try { if (i.dirContext) await must(cmd, { onLine: quietBuild(log) }); else await pipe(archive, cmd, quietBuild(log)); break; }
            catch (e: any) { if (lan === 2) throw e; log(`⚠ Dựng lỗi (${e.message}), thử lại một lần…`); }
          }
        } finally { if (i.dirContext) rmSync(ctx, { recursive: true, force: true }); }
        log(`Dựng xong sau ${Math.round((Date.now() - t0) / 1000)} giây.`);
        if (i.webBundle) { // Git Bash đổi /api thành C:/Program Files/Git/api: chặn bundle hỏng
          const leak = await run(["docker", "run", "--rm", "--entrypoint", "sh", ref, "-c", `d=${i.webRoot ?? "/usr/share/nginx/html"}; n=$(find $d -name '*.js' | wc -l); [ $n -gt 0 ] || { echo 'không thấy tệp .js nào'; exit 3; }; grep -rl 'Program Files' $d || true`], { quiet: true });
          if (leak.code !== 0) throw new Error(`Không kiểm được bundle web (mã ${leak.code}): ${leak.out.trim().slice(-300)}`);
          if (leak.out.trim()) throw new Error(`Bundle web chứa đường dẫn Windows (Program Files): ${leak.out.trim()}`);
        }
      }, i.dirContext ? [archive, ["tar", "-x", "-C", ctx], cmd] : [archive, cmd]);
    }
    log(""); log(`══ Nạp ${refs.join(", ")} vào containerd của ${this.cfg.sshHost} (nén gzip qua ssh)`);
    const ssh = this.sshCmd(`gunzip | ${CTR} import -`);
    await act(log, `Nạp ảnh vào ${this.cfg.sshHost}`, async () => {
      const t0 = Date.now();
      const save = Bun.spawn(["docker", "save", ...refs], { stdout: "pipe", stderr: "pipe" });
      const r = await run(ssh, { stdin: save.stdout.pipeThrough(new CompressionStream("gzip")), onLine: log });
      if ((await save.exited) !== 0) throw new Error(`docker save lỗi: ${(await new Response(save.stderr).text()).trim().slice(-300)}`);
      if (r.code !== 0) throw new Error(`Nạp ảnh vào ${this.cfg.sshHost} lỗi (mã ${r.code}): ${r.out.trim().split("\n").slice(-3).join(" | ")}`);
      if (!(await duAnh())) throw new Error(`Đã nạp nhưng ${this.cfg.sshHost} chưa thấy đủ ảnh ${tag}`);
      log(`Nạp xong sau ${Math.round((Date.now() - t0) / 1000)} giây.`);
      for (const ref of refs) await run(["docker", "image", "rm", ref], { quiet: true });
    }, [["docker", "save", ...refs], ["gzip"], ssh]);
  }

  // Dọn ảnh cũ trên máy: giữ keepTags thẻ mới nhất (theo builds.json, thẻ không rõ coi là cũ nhất) + thẻ đang chạy
  private async donAnhCu(dangChay: string[], log: Log) {
    const tags = [...(await this.nodeTags(true))];
    const luc = (t: string) => this.builds.find((b) => b.tag === t)?.luc ?? "";
    const giu = new Set([...tags.sort((a, b) => luc(b).localeCompare(luc(a))).slice(0, this.cfg.keepTags), ...dangChay]);
    const xoa = tags.filter((t) => !giu.has(t));
    if (!xoa.length) return;
    const names = await this.nodeImages();
    const cmd = this.sshCmd(`${CTR} rm ${xoa.flatMap((t) => this.cfg.images.map((i) => ctrRef(i.repo, t))).filter((n) => names.has(n)).join(" ")}`);
    await act(log, `Dọn ảnh cũ trên ${this.cfg.sshHost}: ${xoa.join(", ")}`, async () => {
      log(`Dọn ảnh cũ trên ${this.cfg.sshHost}: ${xoa.join(", ")}`);
      const r = await run(cmd, { quiet: true });
      if (r.code !== 0) log(`⚠ Dọn ảnh cũ lỗi (bỏ qua): ${r.out.trim().split("\n").slice(-2).join(" ")}`);
    }, [cmd]);
    this.nodeCache = null;
  }

  async build(j: Job, log: Log) {
    await this.repo.ensure(log);
    log("Lấy mã mới từ GitHub…");
    await this.repo.fetch(true);
    const sha = j.sha!;
    const ck = checkOf(j.project, sha);
    if (j.bypass) log(`⚠ BỎ QUA CHẶN (khẩn cấp, ${j.user}, lý do: ${j.reason ?? "?"}): CI ${ck?.status === "ok" ? "đã đạt" : "chưa đạt/chưa chạy"}.`);
    else if (this.cfg.requireCi && ck?.status !== "ok") throw new Error(`Commit ${sha.slice(0, 7)} chưa qua kiểm tra (CI)`);
    if (ck?.status === "ok") log(`Kiểm tra (CI) đạt lúc ${ck.ended} (lượt ${ck.id}).`);
    for (const i of this.cfg.images) if (!i.tuyChon && !(await this.hasPath(sha, i.dockerfile))) throw new Error(`Commit ${sha.slice(0, 7)} không có ${i.dockerfile}`);
    const tag = this.tagFor(sha);
    log(`Commit ${sha.slice(0, 7)}: ${j.subject}`);
    await this.buildImages(sha, j.user, log);
    j.tags = Object.fromEntries((await this.imagesOf(sha)).map((i) => [i.key, tag]));
    const b: Build = { tag, sha, subject: j.subject ?? "", luc: new Date().toISOString(), by: j.user };
    if (!PREVIEW) this.saveBuild(b);
    if (!j.deploy) { log(`Chỉ build, không triển khai. Ảnh ${tag} đã nằm trên ${this.cfg.sshHost}, dùng "Đổi bản" để chạy.`); return; }
    await this.trienKhai(j, b, log);
  }

  async deploy(j: Job, log: Log) {
    await this.repo.ensure(log);
    await this.repo.fetch(true);
    const b = await this.buildOf(j.ref);
    if (!b) throw new Error(`Không có thông tin thẻ ${j.ref} (không suy được commit)`);
    if (!(await this.nodeTags(true)).has(b.tag)) throw new Error(`${this.cfg.sshHost} không còn đủ ảnh ${b.tag}, Build lại commit ${b.sha.slice(0, 7)}`);
    j.sha = b.sha; j.subject = b.subject;
    await this.trienKhai(j, b, log);
  }

  private async trienKhai(j: Job, b: Build, log: Log) {
    const { ns, site, healthPath } = this.cfg, A = this.ANN;
    const truoc = await this.cum(true);
    if (!truoc.ok) throw new Error(truoc.error ?? "Không đọc được trạng thái cụm");
    j.notify = { phienBan: b.tag, tu: truoc.sha, den: b.sha };
    log(""); log(`══ Triển khai ${b.tag} lên ${ns} (đang chạy: ${Object.entries(truoc.tags).map(([k, t]) => `${k} ${t ?? "?"}`).join(", ")})`);
    const now = new Date().toISOString();
    const done: string[] = [];
    const undo = async () => {
      log(`⚠ Quay lui ${done.map((d) => `deploy/${d}`).join(", ")} về bản trước…`);
      for (const d of done) await act(log, `rollout undo deploy/${d}`, () => this.kc(["rollout", "undo", `deploy/${d}`], { onLine: log }));
      if (truoc.sha) await act(log, "trả annotation sha", () => this.kc(["annotate", "--overwrite", `deploy/${this.SHA_ON}`, `${A}/sha=${truoc.sha}`]));
    };
    const names = await this.nodeImages(true);
    for (const ro of this.cfg.rollout) {
      const thieu = this.cfg.images.find((i) => i.tuyChon && Object.values(ro.containers).includes(i.key) && !names.has(ctrRef(i.repo, b.tag)));
      if (thieu && !(PREVIEW && (await this.hasPath(b.sha, thieu.dockerfile)))) { log(""); log(`Thẻ ${b.tag} không có ảnh ${thieu.key} (commit cũ), giữ nguyên Deployment ${ro.deploy}.`); continue; }
      log(""); log(`══ Deployment ${ro.deploy} → ${b.tag} (${Object.keys(ro.containers).join(", ")})`);
      await this.kw(log, `set image deploy/${ro.deploy}`, ["set", "image", `deploy/${ro.deploy}`, ...Object.entries(ro.containers).map(([c, k]) => `${c}=${this.img(k, b.tag)}`)]);
      done.push(ro.deploy);
      if (ro.deploy === this.SHA_ON)
        await this.kw(log, "ghi người/commit triển khai", ["annotate", "--overwrite", `deploy/${ro.deploy}`, `${A}/sha=${b.sha}`, `${A}/by=${j.user.replace(/[^\p{L}\p{N} ._()-]/gu, "")}`, `${A}/at=${now}`]);
      this.cumCache = null;
      if (PREVIEW) continue;
      const r = await this.kc(["rollout", "status", `deploy/${ro.deploy}`, `--timeout=${ro.timeoutSec}s`], { onLine: log });
      if (r.code !== 0) {
        const svc = this.cfg.services.find((s) => s.ref === `deploy/${ro.deploy}` && s.extraLog);
        if (svc) {
          const x = await this.kc(["logs", svc.ref, "-c", svc.extraLog!, "--tail=40"], { quiet: true });
          if (x.out.trim()) { log(`── log ${svc.extraLog} (40 dòng cuối):`); for (const l of x.out.trim().split("\n")) log(l); }
        }
        await undo();
        throw new Error(`Rollout deploy/${ro.deploy} ${b.tag} không lành sau ${Math.round(ro.timeoutSec / 60)} phút, đã rollout undo về ${truoc.tag}. Migration đã chạy (nếu có) KHÔNG được hoàn tác.`);
      }
    }
    if (PREVIEW) { log("[THỬ] bỏ qua theo dõi rollout, kiểm health và dọn ảnh."); return; }
    let h = { ok: false, code: 0, text: "" };
    for (let lan = 0; lan < 6 && !h.ok; lan++) {
      if (lan) await Bun.sleep(5000);
      h = await this.health();
    }
    if (!h.ok) throw new Error(`Đã đổi bản nhưng ${site}${healthPath} không ok: ${h.code} ${h.text}`);
    log(`${site}${healthPath}: ok.`);
    appendFileSync(this.HIST, `${now}\t${b.tag}\t${j.user}\n`);
    this.cumCache = null;
    await this.donAnhCu([b.tag, ...Object.values(truoc.tags).filter((x): x is string => !!x)], log).catch((e) => log(`⚠ Dọn ảnh cũ lỗi (bỏ qua): ${e.message}`));
  }
}
