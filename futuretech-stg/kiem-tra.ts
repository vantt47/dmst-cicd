// Kiểm tra (CI) một commit của FutureTech (KHCN-Thanh-Hoa/futuretech-cds) trước khi cho Build/triển khai lên staging.
//
// Chạy trong container Docker dùng một lần (ảnh ci/Dockerfile: node:22 như apps/api/Dockerfile + git, openssl, psql), KHÔNG
// chạy trên PC: mã của nhánh bất kỳ không đọc được secrets.json, kubeconfig, khoá SSH. Mã nạp bằng `git archive <sha>` cả
// kho, không mount thư mục của PC. Volume ftci-npm-cache giữ bộ nhớ đệm npm.
//
// CSDL kiểm thử: postgres:18-alpine (cùng bản với staging) chung mạng với container kiểm tra, chạy trên tmpfs.
// Kho chưa có workflow CI và chưa có kiểm thử tự động (jest/e2e), nên nhóm API chạy các script có sẵn (lint, format,
// typecheck, build; prettier chỉ cảnh báo vì kho còn tệp chưa định dạng) rồi phần staging làm ở initContainer `migrate`: `prisma migrate deploy` + `prisma db seed` trên CSDL
// trống, chạy lần hai phải không còn migration nào và seed không lỗi (seed phải chạy lại được).
// Nhóm Web: oxlint + build (tsc -b + vite build). Nhóm Website: next build (gồm kiểm tra kiểu), không cần API đang chạy.
//
// Nhóm "Cài đặt" (npm ci cả monorepo) chạy trước, sau đó API, Web và Website chạy song song. Thêm/bớt bước thì sửa GROUPS (và `ci`
// của dự án futuretech trong platform/projects.ts cho khớp).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type StepStatus = "pending" | "running" | "ok" | "warn" | "failed" | "skipped";
type StepDef = { name: string; sh: string; cwd?: string; allowFail?: boolean; timeoutMin?: number; retry?: number };
type GroupDef = { key: string; label: string; env?: Record<string, string>; steps: StepDef[] };

const API = "-w apps/api", WEB = "-w apps/web";
// DB tạm của lượt kiểm tra, không phải bí mật.
const DB_URL = "postgresql://postgres:ci-only-password@127.0.0.1:5432/postgres?schema=public";
const SEED = "SEED_ADMIN_EMAIL=ci-admin@example.com SEED_ADMIN_USERNAME=ciadmin SEED_ADMIN_PASSWORD=ci-only-Password-123 SEED_ADMIN_FULL_NAME='Quản trị CI' npx prisma db seed";
const MIGRATE = "npx prisma migrate deploy > /tmp/migrate.log 2>&1; rc=$?; cat /tmp/migrate.log; exit $rc";
export const GROUPS: GroupDef[] = [
  { key: "cai-dat", label: "Cài đặt", steps: [
    { name: "npm ci", sh: "npm ci --no-audit --no-fund --loglevel=error", retry: 1, timeoutMin: 15 },
  ] },
  { key: "api", label: "API", env: { DATABASE_URL: DB_URL }, steps: [
    { name: "prisma generate", sh: `npm run db:generate ${API}`, timeoutMin: 5 },
    { name: "Lint (eslint)", sh: `npm run lint ${API}`, timeoutMin: 10 },
    { name: "Định dạng (prettier --check, chỉ cảnh báo)", sh: `npm run format:check ${API}`, allowFail: true, timeoutMin: 5 },
    { name: "Typecheck (tsc --noEmit)", sh: `npm run typecheck ${API}`, timeoutMin: 10 },
    { name: "Build (nest build)", sh: `npm run build ${API}`, timeoutMin: 10 },
    { name: "Chờ CSDL kiểm thử", sh: "for i in $(seq 1 60); do pg_isready -q && exit 0; sleep 1; done; exit 1", timeoutMin: 2 },
    { name: "Migration trên Postgres 18 sạch", sh: MIGRATE, cwd: "apps/api", timeoutMin: 5 },
    { name: "Migration lần 2 (không còn gì để chạy)", sh: `(${MIGRATE}) && grep -q 'No pending migrations' /tmp/migrate.log`, cwd: "apps/api", timeoutMin: 5 },
    { name: "Seed (như initContainer migrate)", sh: SEED, cwd: "apps/api", timeoutMin: 5 },
    { name: "Seed lần 2 (chạy lại được)", sh: SEED, cwd: "apps/api", timeoutMin: 5 },
  ] },
  { key: "web", label: "Web", steps: [
    { name: "Lint (oxlint)", sh: `npm run lint ${WEB}`, timeoutMin: 5 },
    { name: "Build (tsc -b + vite build)", sh: `npm run build ${WEB}`, timeoutMin: 10 },
  ] },
  { key: "website", label: "Website", steps: [
    { name: "Build (next build)", sh: "[ -d apps/website ] || { echo 'Commit chưa có apps/website, bỏ qua.'; exit 0; }; NEXT_TELEMETRY_DISABLED=1 npm run build -w apps/website", timeoutMin: 10 },
  ] },
];

export type CheckRun = {
  id: string; sha: string; ref: string; subject: string; user: string;
  status: "queued" | "running" | "ok" | "failed";
  created: string; started?: string; ended?: string; error?: string;
  groups: { key: string; label: string; status: StepStatus; steps: { name: string; status: StepStatus; ms?: number }[] }[];
  log: string[];
  auto?: boolean; superseded?: boolean; // auto: tự chạy khi có push; superseded: nhánh có commit mới trước khi tới lượt
};
export const newCheck = (o: { id: string; sha: string; ref: string; subject: string; user: string }): CheckRun => ({
  ...o, status: "queued", created: new Date().toISOString(), log: [],
  groups: GROUPS.map((g) => ({ key: g.key, label: g.label, status: "pending", steps: g.steps.map((s) => ({ name: s.name, status: "pending" })) })),
});

type Run = (cmd: string[], o?: { onLine?: (l: string) => void; quiet?: boolean }) => Promise<{ code: number; out: string }>;
type Deps = { run: Run; repo: string; log: (l: string) => void; changed: () => void };

const DOCKER_DIR = join(import.meta.dir, "ci");
const PG_IMAGE = "postgres:18-alpine"; // cùng bản chính với StatefulSet postgres của staging
const IMAGE = "ftci:" + createHash("sha256").update(readFileSync(join(DOCKER_DIR, "Dockerfile"))).digest("hex").slice(0, 12);

export async function runCheck(c: CheckRun, d: Deps) {
  const { run, log } = d;
  const must = async (cmd: string[], what: string, quiet = false) => {
    const r = await run(cmd, quiet ? { quiet: true } : { onLine: log });
    if (r.code !== 0) throw new Error(`${what} lỗi (mã ${r.code})${quiet ? ": " + r.out.trim().split("\n").slice(-3).join(" ") : ""}`);
  };
  if ((await run(["docker", "image", "inspect", IMAGE], { quiet: true })).code !== 0) {
    log(`══ Build ảnh môi trường kiểm tra ${IMAGE} (lần đầu hoặc ci/Dockerfile đổi)…`);
    await must(["docker", "build", "--progress=plain", "-t", IMAGE, "-f", join(DOCKER_DIR, "Dockerfile"), DOCKER_DIR], "Build ảnh kiểm tra");
  }
  const name = `ftci-${c.id}`;
  log(`══ Tạo container ${name} (${IMAGE}), nạp mã commit ${c.sha.slice(0, 7)}`);
  await must(["docker", "run", "-d", "--rm", "--name", name, "--cpus", "6", "--memory", "8g",
    "-v", "ftci-npm-cache:/root/.npm", IMAGE], "docker run", true);
  const pg = `${name}-pg`;
  try {
    await must(["docker", "run", "-d", "--rm", "--name", pg, "--network", `container:${name}`, "--memory", "1g",
      "-e", "POSTGRES_PASSWORD=ci-only-password", "-e", "TZ=Asia/Ho_Chi_Minh", "--tmpfs", "/var/lib/postgresql",
      PG_IMAGE, "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"], "Chạy CSDL kiểm thử", true);
    const ga = Bun.spawn(["git", "-C", d.repo, "archive", "--format=tar", c.sha], { stdout: "pipe", stderr: "pipe" });
    const tx = Bun.spawn(["docker", "exec", "-i", name, "tar", "-x", "-C", "/w"], { stdin: ga.stdout, stdout: "pipe", stderr: "pipe" });
    const [gaCode, txCode] = await Promise.all([ga.exited, tx.exited]);
    if (gaCode || txCode) throw new Error(`Nạp mã vào container lỗi: ${(await new Response(ga.stderr).text()) + (await new Response(tx.stderr).text())}`.trim());

    const runGroup = async (g: GroupDef, gs: CheckRun["groups"][number]) => {
      gs.status = "running"; d.changed();
      let failed = false, warned = false;
      for (const [i, s] of g.steps.entries()) {
        const st = gs.steps[i];
        if (failed) { st.status = "skipped"; continue; }
        st.status = "running"; d.changed();
        const t0 = Date.now();
        const lg = (l: string) => log(`[${g.key}] ${l}`);
        let r = { code: 1, out: "" };
        for (let lan = 0; lan <= (s.retry ?? 0); lan++) {
          lg(`▶ ${s.name}${lan ? ` (thử lại lần ${lan})` : ""}`);
          const cmd = ["docker", "exec", "-w", `/w/${s.cwd ?? ""}`.replace(/\/\.?$/, "")];
          for (const [k, v] of Object.entries(g.env ?? {})) cmd.push("-e", `${k}=${v}`);
          cmd.push(name, "timeout", String((s.timeoutMin ?? 20) * 60), "sh", "-c", s.sh);
          r = await run(cmd, { onLine: lg });
          if (r.code === 0) break;
        }
        st.ms = Date.now() - t0;
        if (r.code === 0) { st.status = "ok"; lg(`✔ ${s.name} (${Math.round(st.ms / 1000)} giây)`); }
        else if (s.allowFail) { st.status = "warn"; warned = true; lg(`⚠ ${s.name} lỗi (mã ${r.code}), không chặn`); }
        else { st.status = "failed"; failed = true; lg(`✘ ${s.name} lỗi (mã ${r.code}${r.code === 124 ? ", quá thời gian" : ""})`); }
        d.changed();
      }
      gs.status = failed ? "failed" : warned ? "warn" : "ok"; d.changed();
    };
    // Nhóm đầu (cài đặt) xong mới chạy các nhóm còn lại, song song
    await runGroup(GROUPS[0], c.groups[0]);
    if (c.groups[0].status === "failed") {
      for (const gs of c.groups.slice(1)) { gs.status = "skipped"; for (const s of gs.steps) s.status = "skipped"; }
    } else await Promise.all(GROUPS.slice(1).map((g, i) => runGroup(g, c.groups[i + 1])));
    const bad = c.groups.filter((g) => g.status === "failed").map((g) => g.label);
    if (bad.length) throw new Error(`Kiểm tra không qua: ${bad.join(", ")}`);
  } finally {
    await run(["docker", "rm", "-f", pg], { quiet: true });
    await run(["docker", "rm", "-f", name], { quiet: true });
  }
}
