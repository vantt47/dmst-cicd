// Danh sách dự án × môi trường của nền tảng. Cấu hình nằm trong MÃ (sửa qua commit, có review và lịch sử) vì nó chứa lệnh
// chạy trên PC (nơi giữ kubeconfig, khoá SSH, quyền GHCR). Giao diện chỉ quản lý người dùng, quyền, không sửa cấu hình này.
// Phạm vi đã chốt 27/11/2026: chỉ môi trường staging (production giữ trang prod-deploy riêng).
//
// Thêm dự án: thêm một mục PROJECTS (+ ảnh CI trong platform/ci/<id>/Dockerfile). Thêm kiểu triển khai: viết adapter mới
// trong platform/adapters/ và giao diện web/<kind>.js.
import { join } from "node:path";
import { E, PUBLIC_HOST, WORK } from "./lib";
import { Repo } from "./repo";
import type { CiSpec } from "./ci";
import type { DbCfg } from "./db-dump";
import type { DnsoCfg } from "./notify";
import type { EnvAdapter } from "./adapters/types";
import { GitopsAdapter, type GitopsCfg } from "./adapters/gitops";
import { SshComposeAdapter, type SshComposeCfg } from "./adapters/ssh-compose";
import { K8sImageAdapter, type K8sImageCfg } from "./adapters/k8s-image";
import { K8sCtrAdapter, type K8sCtrCfg } from "./adapters/k8s-ctr";

export type EnvDef = {
  id: string; label: string;
  branch: string;          // nhánh mặc định trong ô Build
  autoDeploy: boolean;     // commit đầu `branch` qua CI thì tự Build & deploy
  site?: string;           // trang của môi trường (liên kết trên thẻ)
  requireCi?: boolean;     // Build phải có CI đạt (mặc định true; bỏ qua chặn vẫn được nếu có quyền)
  autoOpts?: Record<string, boolean>; // tuỳ chọn (adapter.options) cho lượt Build & deploy tự động
  notify?: DnsoCfg;
  db?: DbCfg;              // CSDL cho nút "Dump DB" (bỏ trống: không có nút)
  // requireCi do phần khởi tạo điền vào cfg từ EnvDef, cấu hình không ghi lại
  deploy: GitopsCfg | Omit<SshComposeCfg, "requireCi"> | Omit<K8sImageCfg, "requireCi"> | Omit<K8sCtrCfg, "requireCi">;
};
export type ProjectDef = {
  id: string; name: string; logo: string;
  repoUrl: string; ghRepo: string;
  reference?: string;                // clone sẵn có trên PC, mượn đối tượng git cho lần clone đầu nhanh
  autoCheck: "all" | string[];       // nhánh tự chạy CI khi có push
  ci: CiSpec;
  legacyChecksDir?: string;          // bản xem trước: đọc kết quả CI của trang cũ
  envs: EnvDef[];
};

const CI_DIR = join(import.meta.dir, "ci");
const REG = "ghcr.io/khcn-thanh-hoa";
const M = "/w/ecommerce-monorepo";
const TVC_NPM_CI = "npm ci --no-audit --no-fund --loglevel=error";
// = thuy-san-stg/kiem-tra.ts (lệnh POSIX sh: log TypeORM bỏ dòng `query:`, giữ mã thoát của migration)
const TS_MIGRATE = "DATABASE_URL=postgresql://seafoods_ci:seafoods_ci@127.0.0.1:5432/seafoods_ci NO_COLOR=1 "
  + "node /w/node_modules/typeorm/cli.js migration:run -d dist/database/data-source.js > /tmp/migrate.log 2>&1; rc=$?; grep -v 'query:' /tmp/migrate.log; exit $rc";
// = xang-dau-stg/kiem-tra.ts: DB tạm của lượt kiểm tra (không phải bí mật, như .github/workflows/api.yml của kho)
const XD_DB_URL = "postgresql://postgres:ci-only-password@127.0.0.1:5432/htpetro";
const XD_MIGRATE = "npx prisma migrate deploy > /tmp/migrate.log 2>&1; rc=$?; cat /tmp/migrate.log; exit $rc";
const XD_SEED = "SEED_SYSADMIN_USERNAME=ci-sysadmin SEED_SYSADMIN_PASSWORD=ci-only-Password-123 SEED_SYSADMIN_FULL_NAME='Quản trị CI'";
// = futuretech-stg/kiem-tra.ts: DB tạm của lượt kiểm tra (không phải bí mật)
const FT_DB_URL = "postgresql://postgres:ci-only-password@127.0.0.1:5432/postgres?schema=public";
const FT_SEED = "SEED_ADMIN_EMAIL=ci-admin@example.com SEED_ADMIN_USERNAME=ciadmin SEED_ADMIN_PASSWORD=ci-only-Password-123 SEED_ADMIN_FULL_NAME='Quản trị CI' npx prisma db seed";
const pkgGroup = (key: string) => ({
  key, label: key, dir: `${M}/${key}`,
  steps: [
    { name: "bun install --frozen-lockfile", sh: "bun install --frozen-lockfile", install: true },
    { name: "Typecheck (bun run tsc)", sh: "bun run tsc" },
    { name: "Build (bun run build)", sh: "bun run build" },
  ],
});

export const PROJECTS: ProjectDef[] = [
  {
    id: "san-tmdt", name: "Sàn TMĐT", logo: "logo-thihub.svg",
    repoUrl: E.SAN_REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/5-san-tmdt.git", ghRepo: "KHCN-Thanh-Hoa/5-san-tmdt",
    reference: "D:/DMST/stg-deploy-work/repo",
    autoCheck: "all",
    legacyChecksDir: "D:/DMST/stg-deploy-work/checks",
    // = stg-deploy/checks.ts (chạy lại các job của .github/workflows/ci.yml). Sửa ci.yml thì sửa ở đây cho khớp.
    ci: {
      name: "stgci", dockerDir: join(CI_DIR, "san-tmdt"), workdir: M, cpus: 12, memory: "16g",
      cache: "stgci-bun-cache-u:/home/bun/.bun/install/cache",
      groups: [
        { key: "route-cu", label: "route-cu", dir: M, steps: [{ name: "Giao diện không gọi route cũ", sh: "node scripts/kiem-route-cu.mjs" }] },
        { key: "quet-vitu", label: "quet-vitu", dir: M, steps: [{ name: "Không còn dấu vết Vitu", sh: "node scripts/quet-vitu.mjs" }] },
        {
          key: "backend", label: "backend", dir: `${M}/backend`,
          env: { NODE_ENV: "test", JWT_SECRET: "ci-fake-jwt-secret", JWT_REFRESH_SECRET: "ci-fake-jwt-refresh-secret", DATABASE_URL: "postgresql://ci:ci@localhost:5432/ci" },
          steps: [
            { name: "bun install --frozen-lockfile", sh: "bun install --frozen-lockfile", install: true },
            { name: "Chuẩn bị embedded-postgres (symlink thư viện)", sh: "cd node_modules/@embedded-postgres/linux-x64 && node scripts/hydrate-symlinks.js" },
            { name: "prisma generate", sh: "bun x prisma generate" },
            { name: "Typecheck (tsc --noEmit)", sh: "bun x tsc --noEmit -p tsconfig.json" },
            { name: "Sinh OpenAPI v1 và kiểu api-client", sh: "bun run api:generate" },
            { name: "So sánh OpenAPI v1 với mốc route cũ", sh: "bun run api:compare" },
            { name: "Kiểm thử packages/api-client", dir: `${M}/packages/api-client`, sh: "bun test" },
            {
              name: "Hợp đồng API v1 đã sinh lại", dir: `${M}/packages/api-client`,
              sh: 'if [ -n "$(git status --porcelain -- openapi src/generated)" ]; then echo "Hợp đồng API v1 đổi nhưng chưa sinh lại. Chạy: cd ecommerce-monorepo/backend && bun run api:generate, rồi commit."; git status --short -- openapi src/generated; git diff --stat -- openapi src/generated; exit 1; fi',
            },
            { name: "Kiểm thử hợp đồng API v1", sh: "bun x jest test/v1 test/livestream test/support/contract-v1 --maxWorkers=4", timeoutMin: 30 },
            { name: "Kiểm thử (jest, chưa chặn)", sh: "bun run test", allowFail: true, timeoutMin: 30 },
          ],
        },
        pkgGroup("phone"), pkgGroup("manage"), pkgGroup("seller-center"),
      ],
    },
    envs: [
      {
        id: "staging", label: "Staging", branch: "staging", autoDeploy: false, site: "https://sangiaodich.dmst.vn/",
        db: { via: "k8s", kubeconfig: E.SAN_STG_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "tmdt-data", selector: "cnpg.io/cluster=pg,cnpg.io/instanceRole=primary", container: "postgres", name: "tmdt" }, // CloudNativePG
        notify: {
          duAn: "5-san-tmdt", moiTruong: "staging", trang: "https://sangiaodich.dmst.vn/",
          ok: "Build thành công: bản thử nghiệm đã cập nhật, mời mọi người vào kiểm tra",
          fail: "Build thất bại: bản thử nghiệm vẫn chạy bản cũ, đội kỹ thuật đang xử lý",
        },
        deploy: {
          kind: "gitops-kustomize", branch: "staging", kpath: "ecommerce-monorepo/deploy/k8s/clusters/staging/kustomization.yaml",
          root: "ecommerce-monorepo", kubeconfig: E.SAN_STG_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml",
          proxyPort: Number(E.SAN_STG_PROXY_PORT ?? 8088), flux: { ns: "flux-system", source: "tmdt", ks: "staging" },
          ghOrg: "KHCN-Thanh-Hoa", tagPrefix: "stg", hideTags: /production|^prod-/,
          publicUrl: `https://${PUBLIC_HOST}/p/san-tmdt/staging/`, commitLabel: "Staging (dmst-cicd)",
          services: [
            { key: "backend", label: "Backend API", note: "api-sangiaodich.dmst.vn", image: `${REG}/tmdt-backend`, ns: "tmdt", deploy: "backend", container: "backend", also: ["backend-worker"], defaultBuild: true,
              build: { context: "backend", file: "backend/Dockerfile", target: "runtime", suffix: "", scan: true } },
            { key: "migrate", label: "Migrate CSDL", note: "initContainer của backend: migrate + seed vùng trước khi backend chạy", image: `${REG}/tmdt-migrate`, ns: "tmdt", deploy: "backend", init: "migrate", also: ["backend-worker"], defaultBuild: true,
              build: { context: "backend", file: "backend/Dockerfile.migrate", suffix: "" } },
            { key: "web", label: "Web", note: "sangiaodich, nguoiban-, quantri-sangiaodich.dmst.vn", image: `${REG}/tmdt-web`, ns: "tmdt", deploy: "web", container: "web",
              build: { context: ".", file: "deploy/nginx/Dockerfile", target: "k8s", suffix: "-staging", scan: true, args: {
                VITE_API_URL: "https://sangiaodich.dmst.vn/api",
                VITE_GOOGLE_CLIENT_ID: "764794139184-sn5rdvuqkqevqtrupcl8kkm7p53h5d1g.apps.googleusercontent.com",
                VITE_SELLER_CENTER_URL: "https://nguoiban-sangiaodich.dmst.vn",
                SAN_TEN_MIEN: "", // "" đường dẫn; "{san}-sangiaodich.dmst.vn" tên miền con
              } } },
            { key: "ome-agent", label: "OME agent", note: "sidecar của ome-origin, ns tmdt-live", image: `${REG}/tmdt-ome-agent`, ns: "tmdt-live", deploy: "ome-origin", container: "agent",
              build: { context: "deploy/ome/agent", file: "deploy/ome/agent/Dockerfile", suffix: "" } },
          ],
        },
      },
    ],
  },
  {
    // DNSO: CI = dnso-stg/kiem-tra.ts; staging trên DMST_05. (Staging Senow/HappyFinate không quản lý ở đây, quyết định 28/11/2026.)
    id: "dnso", name: "DNSO", logo: "logo-dnso.svg",
    repoUrl: E.DNSO_REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/doanhnghiepso.git", ghRepo: "KHCN-Thanh-Hoa/doanhnghiepso",
    reference: "D:/DMST/dnso-stg-work/repo",
    autoCheck: ["staging", "main"],
    legacyChecksDir: "D:/DMST/dnso-stg-work/checks",
    ci: {
      name: "dnsoci", dockerDir: join(CI_DIR, "dnso"), workdir: "/w/app", cpus: 10, memory: "12g",
      cache: "dnsoci-bun-cache:/root/.bun/install/cache", firstGroupFirst: true,
      // CSDL kiểm thử trùng postgres-kiem-thu trong app/docker-compose.yml (cổng 5435, tmpfs)
      sidecar: {
        image: "postgres:16-alpine", memory: "2g",
        runArgs: ["-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=cds_kiem_thu_pass", "-e", "POSTGRES_DB=cds_kiem_thu",
          "-e", "TZ=Asia/Ho_Chi_Minh", "-e", "PGTZ=Asia/Ho_Chi_Minh", "--tmpfs", "/var/lib/postgresql/data"],
        cmd: ["-c", "port=5435", "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
      },
      groups: [
        { key: "cai-dat", label: "Cài đặt", steps: [
          { name: "bun install --frozen-lockfile", sh: "bun install --frozen-lockfile", retry: 1 },
          { name: "Dựng CSDL kiểm thử (kiem-thu:csdl → scripts/migrate.ts)", sh: "bun run kiem-thu:csdl", timeoutMin: 15 },
        ] },
        { key: "typecheck", label: "Typecheck", steps: [{ name: "bun run typecheck", sh: "bun run typecheck", timeoutMin: 15 }] },
        { key: "kiem-thu", label: "Kiểm thử", steps: [
          { name: "kiem-thu:don-vi (tầng 1 + quét tầng 4 + tự kiểm tầng 5)", sh: "bun run kiem-thu:don-vi", timeoutMin: 20 },
          { name: "kiem-thu:ten-mien (định tuyến tên miền)", sh: "bun run kiem-thu:ten-mien", timeoutMin: 5 },
        ] },
        { key: "build", label: "Build", steps: [{ name: "bun run build", sh: "bun run build", timeoutMin: 15 }] },
      ],
    },
    envs: [
      {
        id: "staging", label: "Staging", branch: "staging", autoDeploy: true, site: "https://stg-dmst-dnso.dmst.vn",
        db: { via: "compose", sshHost: E.DNSO_STG_SSH ?? "DMST_05", remoteDir: "/opt/dnso-staging", service: "postgres", user: "postgres", name: "erp" },
        notify: {
          duAn: "DNSO", moiTruong: "staging", trang: "https://stg-dmst-dnso.dmst.vn",
          ok: "Staging DNSO đã cập nhật bản mới, mời mọi người vào kiểm tra",
          fail: "Cập nhật staging DNSO thất bại: vẫn chạy bản cũ, đội kỹ thuật đang xử lý",
        },
        deploy: {
          kind: "ssh-compose", sshHost: E.DNSO_STG_SSH ?? "DMST_05", remoteDir: "/opt/dnso-staging",
          site: "https://stg-dmst-dnso.dmst.vn", keepTags: 6, legacyJobsDir: "D:/DMST/dnso-stg-work/jobs",
        },
      },
    ],
  },
  {
    id: "thi-vien-chuc", name: "Thi viên chức", logo: "logo-tvc.svg",
    repoUrl: E.TVC_REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/thi-vien-chuc.git", ghRepo: "KHCN-Thanh-Hoa/thi-vien-chuc",
    reference: "D:/DMST/tvc-stg-work/repo",
    autoCheck: ["main"],
    legacyChecksDir: "D:/DMST/tvc-stg-work/checks",
    // = tvc-stg/kiem-tra.ts: schema.sql + seed.sql trên Postgres 16 sạch, build backend, frontend (+ candidate, chỉ cảnh báo)
    ci: {
      name: "tvcci", dockerDir: join(CI_DIR, "tvc"), workdir: "/w", cpus: 6, memory: "8g",
      cache: "tvcci-npm-cache:/root/.npm",
      sidecar: {
        image: "postgres:16-alpine", memory: "2g",
        runArgs: ["-e", "POSTGRES_USER=recruit_ci", "-e", "POSTGRES_PASSWORD=recruit_ci", "-e", "POSTGRES_DB=recruit_exam_ci",
          "-e", "TZ=Asia/Ho_Chi_Minh", "--tmpfs", "/var/lib/postgresql/data"],
        cmd: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
      },
      groups: [
        { key: "csdl", label: "CSDL", steps: [
          { name: "Chờ CSDL kiểm thử", sh: "for i in $(seq 1 60); do pg_isready -q && exit 0; sleep 1; done; exit 1", timeoutMin: 2 },
          { name: "database/schema.sql", sh: "psql -v ON_ERROR_STOP=1 -q -f database/schema.sql", timeoutMin: 5 },
          { name: "database/seed.sql", sh: "psql -v ON_ERROR_STOP=1 -q -f database/seed.sql", timeoutMin: 5 },
          { name: "seed.sql lần 2 (idempotent)", sh: "psql -v ON_ERROR_STOP=1 -q -1 -f database/seed.sql", timeoutMin: 5, allowFail: true },
        ] },
        { key: "backend", label: "Backend", steps: [
          { name: "npm ci", sh: TVC_NPM_CI, dir: "/w/backend", retry: 1, timeoutMin: 10 },
          { name: "prisma generate", sh: "npx prisma generate", dir: "/w/backend", retry: 1, timeoutMin: 5 },
          { name: "npm run build (nest build)", sh: "npm run build", dir: "/w/backend", timeoutMin: 10 },
        ] },
        { key: "frontend", label: "Frontend", steps: [
          { name: "npm ci", sh: TVC_NPM_CI, dir: "/w/frontend", retry: 1, timeoutMin: 10 },
          { name: "npm run build:uat (tsc + vite)", sh: "npm run build:uat", dir: "/w/frontend", timeoutMin: 10 },
        ] },
        { key: "candidate", label: "Candidate FE", steps: [
          { name: "npm ci", sh: `test ! -d candidate-frontend || (cd candidate-frontend && ${TVC_NPM_CI})`, retry: 1, timeoutMin: 10, allowFail: true },
          { name: "npm run build (tsc + vite)", sh: "test ! -d candidate-frontend || (cd candidate-frontend && npm run build)", timeoutMin: 10, allowFail: true },
        ] },
      ],
    },
    envs: [
      {
        id: "staging", label: "Staging", branch: "main", autoDeploy: true, site: "https://stg-thi-vien-chuc.dmst.vn",
        db: { via: "k8s", kubeconfig: E.TVC_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-thi-vien-chuc", pod: "db-0", container: "postgres", user: "recruit_uat", name: "recruit_exam_uat" },
        autoOpts: { resetDb: true }, // = AUTO_RESET_DB=1 của tvc-stg: lượt tự động được làm lại CSDL khi schema.sql đổi
        notify: {
          duAn: "Thi viên chức", moiTruong: "staging", trang: "https://stg-thi-vien-chuc.dmst.vn",
          ok: "Staging Thi viên chức đã cập nhật bản mới, mời mọi người vào kiểm tra",
          fail: "Cập nhật staging Thi viên chức thất bại: vẫn chạy bản cũ, đội kỹ thuật đang xử lý",
        },
        deploy: {
          kind: "k8s-image", kubeconfig: E.TVC_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", proxyPort: Number(E.TVC_PROXY_PORT ?? 8089),
          ns: "stg-thi-vien-chuc", imgApp: `${REG}/thi-vien-chuc-app`, imgDb: `${REG}/thi-vien-chuc-db`,
          dbUser: "recruit_uat", dbName: "recruit_exam_uat", site: "https://stg-thi-vien-chuc.dmst.vn", ghOrg: "KHCN-Thanh-Hoa",
          legacyBuildsFile: "D:/DMST/tvc-stg-work/builds.json", legacyJobsDir: "D:/DMST/tvc-stg-work/jobs",
        },
      },
    ],
  },
  {
    // Thủy sản (Seafoods/TOMI): CI = thuy-san-stg/kiem-tra.ts; staging trên cụm k3s chung, ảnh nạp thẳng vào containerd của
    // DMST_03 (không registry). Trang riêng chạy thật: thuy-san-stg (stg-deploy-thuy-san.dmst.vn), thêm 14/12/2026.
    id: "thuy-san", name: "Thủy sản", logo: "logo-thuy-san.svg",
    repoUrl: E.THUY_SAN_REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/ql-thuy-san.git", ghRepo: "KHCN-Thanh-Hoa/ql-thuy-san",
    reference: "D:/DMST/thuy-san-stg-work/repo",
    autoCheck: ["main"],
    legacyChecksDir: "D:/DMST/thuy-san-stg-work/checks",
    ci: {
      name: "tsci", dockerDir: join(CI_DIR, "thuy-san"), workdir: "/w", cpus: 6, memory: "8g",
      cache: "tsci-npm-cache:/root/.npm", firstGroupFirst: true,
      sidecar: {
        image: "postgres:17-alpine", memory: "1g",
        runArgs: ["-e", "POSTGRES_USER=seafoods_ci", "-e", "POSTGRES_PASSWORD=seafoods_ci", "-e", "POSTGRES_DB=seafoods_ci",
          "-e", "TZ=Asia/Ho_Chi_Minh", "--tmpfs", "/var/lib/postgresql/data"],
        cmd: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
      },
      groups: [
        { key: "cai-dat", label: "Cài đặt", steps: [{ name: "npm ci", sh: TVC_NPM_CI, retry: 1, timeoutMin: 10 }] },
        { key: "api", label: "API", steps: [
          { name: "Typecheck (tsc --noEmit)", sh: "npm run typecheck --workspace=@seafoods/api", timeoutMin: 10 },
          { name: "Build (nest build)", sh: "npm run build --workspace=@seafoods/api", timeoutMin: 10 },
          { name: "Chờ CSDL kiểm thử", sh: "for i in $(seq 1 60); do pg_isready -q && exit 0; sleep 1; done; exit 1", timeoutMin: 2 },
          { name: "Migration trên Postgres 17 sạch", sh: TS_MIGRATE, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Migration lần 2 (không còn gì để chạy)", sh: `(${TS_MIGRATE}) && grep -q 'No migrations are pending' /tmp/migrate.log`, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Định dạng (prettier --check, chưa chặn)", sh: "npx prettier --check . > /tmp/prettier.log 2>&1; rc=$?; tail -n 30 /tmp/prettier.log; exit $rc", dir: "/w/apps/api", allowFail: true, timeoutMin: 5 },
        ] },
        { key: "web", label: "Web", steps: [
          { name: "Typecheck (tsc -b)", sh: "npm run typecheck --workspace=@seafoods/web", timeoutMin: 10 },
          { name: "Lint (oxlint)", sh: "npm run lint --workspace=@seafoods/web", timeoutMin: 5 },
          { name: "Kiểm thử (vitest)", sh: "npm run test --workspace=@seafoods/web", timeoutMin: 10 },
          { name: "Build (tsc + vite)", sh: "npm run build --workspace=@seafoods/web", timeoutMin: 10 },
        ] },
      ],
    },
    envs: [
      {
        id: "staging", label: "Staging", branch: "main", autoDeploy: true, site: "https://stg-thuy-san.dmst.vn",
        db: { via: "k8s", kubeconfig: E.THUY_SAN_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-thuy-san", pod: "postgres-0", container: "postgres", user: "seafoods", name: "seafoods" },
        notify: {
          duAn: "Thủy sản", moiTruong: "staging", trang: "https://stg-thuy-san.dmst.vn",
          ok: "Staging Thủy sản đã cập nhật bản mới, mời mọi người vào kiểm tra",
          fail: "Cập nhật staging Thủy sản thất bại: vẫn chạy bản cũ, đội kỹ thuật đang xử lý",
        },
        deploy: {
          kind: "k8s-ctr", kubeconfig: E.THUY_SAN_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-thuy-san",
          sshHost: E.THUY_SAN_SSH ?? "DMST_03", node: "tt-dmst-03",
          site: "https://stg-thuy-san.dmst.vn", healthPath: "/api/v1/health/ready", healthText: "ready", keepTags: 6,
          images: [
            { key: "api", repo: "seafoods-api", dockerfile: "deploy/docker/api.Dockerfile" },
            { key: "web", repo: "seafoods-web", dockerfile: "deploy/docker/web.Dockerfile", webBundle: true },
          ],
          // initContainer migrate (cùng ảnh api) chạy migration TypeORM trước khi api mới nhận truy cập
          rollout: [
            { deploy: "api", containers: { migrate: "api", api: "api" }, timeoutSec: 420 },
            { deploy: "web", containers: { web: "web" }, timeoutSec: 180 },
          ],
          services: [
            { key: "api", label: "API", note: "NestJS · initContainer migrate chạy migration · PVC api-storage", ref: "deploy/api", container: "api", restart: true, extraLog: "migrate" },
            { key: "web", label: "Web", note: "nginx: SPA + chuyển /api/ sang api", ref: "deploy/web", container: "web", restart: true },
            { key: "postgres", label: "PostgreSQL 17", note: "StatefulSet postgres trên sangd-stg-01", ref: "sts/postgres", container: "postgres" },
            { key: "redis", label: "Redis 7", note: "Deployment redis trên sangd-stg-01, không lưu bền", ref: "deploy/redis", container: "redis" },
          ],
        },
      },
    ],
  },
  {
    // HTPetro (quản lý chuỗi cây xăng): CI = xang-dau-stg/kiem-tra.ts; staging trên cụm k3s chung, ảnh nạp thẳng vào containerd
    // của DMST_03 (không registry), như runbook infra/k8s/README.md của kho. Trang riêng chạy thật: xang-dau-stg
    // (stg-deploy-xang-dau.dmst.vn), thêm 19/12/2026.
    id: "xang-dau", name: "HTPetro", logo: "logo-xang-dau.svg",
    repoUrl: E.XANG_DAU_REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/ql-xang-dau.git", ghRepo: "KHCN-Thanh-Hoa/ql-xang-dau",
    reference: "D:/DMST/xang-dau-stg-work/repo",
    autoCheck: ["main"],
    legacyChecksDir: "D:/DMST/xang-dau-stg-work/checks",
    ci: {
      name: "xdci", dockerDir: join(CI_DIR, "xang-dau"), workdir: "/w", cpus: 6, memory: "8g",
      cache: "xdci-npm-cache:/root/.npm", firstGroupFirst: true,
      sidecar: {
        image: "postgres:16-alpine", memory: "1g",
        runArgs: ["-e", "POSTGRES_PASSWORD=ci-only-password", "-e", "TZ=Asia/Ho_Chi_Minh", "--tmpfs", "/var/lib/postgresql/data"],
        cmd: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
      },
      groups: [
        { key: "cai-dat", label: "Cài đặt", steps: [{ name: "npm ci", sh: TVC_NPM_CI, retry: 1, timeoutMin: 15 }] },
        { key: "api", label: "API", env: { DATABASE_URL: XD_DB_URL }, steps: [
          { name: "prisma generate", sh: "npm run prisma:generate -w apps/api", timeoutMin: 5 },
          { name: "Lint (eslint)", sh: "npm run lint -w apps/api", timeoutMin: 10 },
          { name: "Định dạng (prettier --check)", sh: "npm run format:check -w apps/api", timeoutMin: 5 },
          { name: "Typecheck (tsc --noEmit)", sh: "npm run typecheck -w apps/api", timeoutMin: 10 },
          { name: "Build (nest build)", sh: "npm run build -w apps/api", timeoutMin: 10 },
          { name: "Kiểm thử đơn vị (jest)", sh: "npm run test -w apps/api", timeoutMin: 15 },
          { name: "Chờ CSDL kiểm thử", sh: "for i in $(seq 1 60); do pg_isready -q && exit 0; sleep 1; done; exit 1", timeoutMin: 2 },
          { name: "Migration trên Postgres 16 sạch", sh: XD_MIGRATE, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Migration lần 2 (không còn gì để chạy)", sh: `(${XD_MIGRATE}) && grep -q 'No pending migrations' /tmp/migrate.log`, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Seed (như initContainer migrate)", sh: `${XD_SEED} npm run seed`, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Seed lần 2 (chạy lại được)", sh: `${XD_SEED} npm run seed`, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Kiểm thử e2e (jest, database htpetro_test)", sh: "npm run test:e2e -w apps/api", timeoutMin: 25 },
        ] },
        { key: "web", label: "Web", steps: [
          { name: "Lint (oxlint)", sh: "npm run lint -w apps/web", timeoutMin: 5 },
          { name: "Build (tsc --noEmit + vite build)", sh: "npm run build -w apps/web", timeoutMin: 10 },
        ] },
      ],
    },
    envs: [
      {
        id: "staging", label: "Staging", branch: "main", autoDeploy: true, site: "https://htpetro.dmst.vn",
        db: { via: "k8s", kubeconfig: E.XANG_DAU_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-xang-dau", pod: "postgres-0", container: "postgres", user: "htpetro", name: "htpetro" },
        notify: {
          duAn: "HTPetro", moiTruong: "staging", trang: "https://htpetro.dmst.vn",
          ok: "Staging HTPetro đã cập nhật bản mới, mời mọi người vào kiểm tra",
          fail: "Cập nhật staging HTPetro thất bại: vẫn chạy bản cũ, đội kỹ thuật đang xử lý",
        },
        deploy: {
          kind: "k8s-ctr", kubeconfig: E.XANG_DAU_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-xang-dau",
          sshHost: E.XANG_DAU_SSH ?? "DMST_03", node: "tt-dmst-03",
          site: "https://htpetro.dmst.vn", healthPath: "/api/v1/health/ready", healthText: '"database":"up"', keepTags: 6,
          images: [
            { key: "api", repo: "htpetro-api", dockerfile: "apps/api/Dockerfile", dirContext: true },
            { key: "web", repo: "htpetro-web", dockerfile: "infra/web.Dockerfile", dirContext: true, webBundle: true, webRoot: "/srv" },
          ],
          // initContainer migrate (cùng ảnh api) chạy prisma migrate deploy + seed trước khi api mới nhận truy cập; worker cùng ảnh api
          rollout: [
            { deploy: "api", containers: { migrate: "api", api: "api" }, timeoutSec: 420 },
            { deploy: "worker", containers: { worker: "api" }, timeoutSec: 180 },
            { deploy: "web", containers: { web: "web" }, timeoutSec: 180 },
          ],
          services: [
            { key: "api", label: "API", note: "NestJS · initContainer migrate chạy migration + seed · PVC storage", ref: "deploy/api", container: "api", restart: true, extraLog: "migrate" },
            { key: "worker", label: "Worker", note: "Đồng bộ SGas, M-Invoice · ảnh api, Recreate · PVC storage", ref: "deploy/worker", container: "worker", restart: true },
            { key: "web", label: "Web", note: "Caddy: giao diện + chuyển /api sang api", ref: "deploy/web", container: "web", restart: true },
            { key: "postgres", label: "PostgreSQL 16", note: "StatefulSet postgres trên sangd-stg-01", ref: "sts/postgres", container: "postgres" },
          ],
        },
      },
    ],
  },  {
    // FutureTech (quản lý trung tâm: CRM tuyển sinh, LMS): CI = futuretech-stg/kiem-tra.ts; staging trên cụm k3s chung, ảnh nạp
    // thẳng vào containerd của sangd-stg-01 (SANGD_STG_01, không registry), như infra/k8s/README.md của kho. Trang riêng chạy
    // thật: futuretech-stg (stg-deploy-futuretech.dmst.vn), thêm 24/12/2026.
    id: "futuretech", name: "FutureTech", logo: "logo-futuretech.svg",
    repoUrl: E.FUTURETECH_REPO_URL ?? "git@github-tt47:KHCN-Thanh-Hoa/futuretech-cds.git", ghRepo: "KHCN-Thanh-Hoa/futuretech-cds",
    reference: "D:/DMST/futuretech-stg-work/repo",
    autoCheck: ["main"],
    legacyChecksDir: "D:/DMST/futuretech-stg-work/checks",
    ci: {
      name: "ftci", dockerDir: join(CI_DIR, "futuretech"), workdir: "/w", cpus: 6, memory: "8g",
      cache: "ftci-npm-cache:/root/.npm", firstGroupFirst: true,
      sidecar: {
        image: "postgres:18-alpine", memory: "1g",
        runArgs: ["-e", "POSTGRES_PASSWORD=ci-only-password", "-e", "TZ=Asia/Ho_Chi_Minh", "--tmpfs", "/var/lib/postgresql"],
        cmd: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
      },
      groups: [
        { key: "cai-dat", label: "Cài đặt", steps: [{ name: "npm ci", sh: TVC_NPM_CI, retry: 1, timeoutMin: 15 }] },
        { key: "api", label: "API", env: { DATABASE_URL: FT_DB_URL }, steps: [
          { name: "prisma generate", sh: "npm run db:generate -w apps/api", timeoutMin: 5 },
          { name: "Lint (eslint)", sh: "npm run lint -w apps/api", timeoutMin: 10 },
          { name: "Định dạng (prettier --check, chỉ cảnh báo)", sh: "npm run format:check -w apps/api", allowFail: true, timeoutMin: 5 },
          { name: "Typecheck (tsc --noEmit)", sh: "npm run typecheck -w apps/api", timeoutMin: 10 },
          { name: "Build (nest build)", sh: "npm run build -w apps/api", timeoutMin: 10 },
          { name: "Chờ CSDL kiểm thử", sh: "for i in $(seq 1 60); do pg_isready -q && exit 0; sleep 1; done; exit 1", timeoutMin: 2 },
          { name: "Migration trên Postgres 18 sạch", sh: XD_MIGRATE, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Migration lần 2 (không còn gì để chạy)", sh: `(${XD_MIGRATE}) && grep -q 'No pending migrations' /tmp/migrate.log`, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Seed (như initContainer migrate)", sh: FT_SEED, dir: "/w/apps/api", timeoutMin: 5 },
          { name: "Seed lần 2 (chạy lại được)", sh: FT_SEED, dir: "/w/apps/api", timeoutMin: 5 },
        ] },
        { key: "web", label: "Web", steps: [
          { name: "Lint (oxlint)", sh: "npm run lint -w apps/web", timeoutMin: 5 },
          { name: "Build (tsc -b + vite build)", sh: "npm run build -w apps/web", timeoutMin: 10 },
        ] },
        { key: "website", label: "Website", steps: [
          { name: "Build (next build)", sh: "[ -d apps/website ] || { echo 'Commit chưa có apps/website, bỏ qua.'; exit 0; }; NEXT_TELEMETRY_DISABLED=1 npm run build -w apps/website", timeoutMin: 10 },
        ] },
      ],
    },
    envs: [
      {
        id: "staging", label: "Staging", branch: "main", autoDeploy: true, site: "https://stg-futuretech.dmst.vn",
        db: { via: "k8s", kubeconfig: E.FUTURETECH_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-futuretech", pod: "postgres-0", container: "postgres", user: "futuretech", name: "futuretech" },
        notify: {
          duAn: "FutureTech", moiTruong: "staging", trang: "https://stg-futuretech.dmst.vn",
          ok: "Staging FutureTech đã cập nhật bản mới, mời mọi người vào kiểm tra",
          fail: "Cập nhật staging FutureTech thất bại: vẫn chạy bản cũ, đội kỹ thuật đang xử lý",
        },
        deploy: {
          kind: "k8s-ctr", kubeconfig: E.FUTURETECH_KUBECONFIG ?? "C:/Users/Admin/.kube/tmdt-staging.yaml", ns: "stg-futuretech",
          sshHost: E.FUTURETECH_SSH ?? "SANGD_STG_01", node: "sangd-stg-01",
          site: "https://stg-futuretech.dmst.vn", healthPath: "/api/health", healthText: '"database":"up"', keepTags: 6,
          images: [
            { key: "api", repo: "futuretech-api", dockerfile: "apps/api/Dockerfile", dirContext: true },
            { key: "web", repo: "futuretech-web", dockerfile: "infra/web.Dockerfile", dirContext: true, webBundle: true },
            { key: "website", repo: "futuretech-website", dockerfile: "infra/website.Dockerfile", dirContext: true, tuyChon: true },
          ],
          // initContainer migrate (cùng ảnh api) chạy prisma migrate deploy + prisma db seed trước khi api mới nhận truy cập
          rollout: [
            { deploy: "api", containers: { migrate: "api", api: "api" }, timeoutSec: 420 },
            // trước web: nginx của web chuyển trang gốc sang website (manifest: futuretech-stg/k8s/website.yaml)
            { deploy: "website", containers: { website: "website" }, timeoutSec: 180 },
            { deploy: "web", containers: { web: "web" }, timeoutSec: 180 },
          ],
          services: [
            { key: "api", label: "API", note: "NestJS · initContainer migrate chạy migration + seed · PVC storage", ref: "deploy/api", container: "api", restart: true, extraLog: "migrate" },
            { key: "web", label: "Web", note: "nginx: ứng dụng quản lý ở /app, chuyển /api sang api, còn lại sang website", ref: "deploy/web", container: "web", restart: true },
            { key: "website", label: "Website", note: "Next.js: website công khai", ref: "deploy/website", container: "website", restart: true },
            { key: "postgres", label: "PostgreSQL 18", note: "StatefulSet postgres, PVC data-postgres-0", ref: "sts/postgres", container: "postgres" },
            { key: "redis", label: "Redis", note: "Bộ đếm rate limit, không PVC", ref: "deploy/redis", container: "redis", restart: true },
          ],
        },
      },
    ],
  },
];

// ---------------- Khởi tạo ----------------
export type ProjectRt = { def: ProjectDef; repo: Repo; envs: Map<string, { def: EnvDef; adapter: EnvAdapter }> };
export const RT = new Map<string, ProjectRt>();
for (const p of PROJECTS) {
  const root = join(WORK, "projects", p.id);
  const repo = new Repo(p.repoUrl, root, p.ghRepo, p.reference);
  const envs = new Map<string, { def: EnvDef; adapter: EnvAdapter }>();
  for (const e of p.envs) {
    const d = e.deploy, dir = join(root, e.id), requireCi = e.requireCi !== false;
    const adapter: EnvAdapter =
      d.kind === "gitops-kustomize" ? new GitopsAdapter(p.id, d, repo, dir)
      : d.kind === "ssh-compose" ? new SshComposeAdapter(p.id, { ...d, requireCi }, repo, dir)
      : d.kind === "k8s-image" ? new K8sImageAdapter(p.id, { ...d, requireCi }, repo, dir)
      : d.kind === "k8s-ctr" ? new K8sCtrAdapter(p.id, { ...d, requireCi }, repo, dir)
      : (() => { throw new Error(`Kiểu triển khai không hỗ trợ: ${(d as any).kind}`); })();
    envs.set(e.id, { def: e, adapter });
  }
  RT.set(p.id, { def: p, repo, envs });
}
