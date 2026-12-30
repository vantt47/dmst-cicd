# dmst-cicd

Công cụ CI/CD của các dự án DMST, tách khỏi repo ứng dụng.

## Build, deploy ở đâu

Từ 30/12/2026 mọi việc kiểm tra, build, deploy staging làm ở **https://cicd.dmst.vn** (thư mục [platform](platform), Scheduled
Task `dmst-cicd`, chạy thật, `D:\DMST\cicd-work`): Sàn TMĐT, DNSO (DMST_05), Thi viên chức, Thủy sản, HTPetro, FutureTech.
Đăng nhập bằng tài khoản Google đã được mời. Push vào nhánh được theo dõi thì tự kiểm tra; dự án bật `autoDeploy` thì đạt là
tự deploy.

Các trang riêng `stg-deploy` (bản staging), `dnso-stg`, `tvc-stg`, `thuy-san-stg`, `xang-dau-stg`, `futuretech-stg` **đã tắt**
(Scheduled Task bị Disable). Không bật lại khi nền tảng đang chạy: hai nơi cùng tự deploy một môi trường sẽ giẫm lên nhau. Mã
còn giữ để quay lui; các mục về từng trang bên dưới chỉ để tra cứu. Còn chạy riêng: `dnso-hf` (staging Senow, nền tảng không
quản lý). Bản production của `stg-deploy` không thuộc nền tảng.

```powershell
# cài/chạy lại nền tảng (bản thật)
powershell -ExecutionPolicy Bypass -File D:\DMST\cicd-work\cicd\platform\start.ps1 -Install -Live
```

## Báo nhóm Doanh nghiệp số

Mỗi lượt triển khai xong gửi một tin kết quả vào nhóm Nhắn tin của Doanh nghiệp số DMST (https://dmst.dnso.vn).

- **Cài cho một môi trường**: mở trang môi trường trên https://cicd.dmst.vn (cần quyền quản lý dự án), ô **Báo nhóm Doanh
  nghiệp số** ở cột phải: dán link nhóm (sao chép trên thanh địa chỉ, dạng `https://dmst.dnso.vn/nhan-tin/<mã>`) rồi bấm
  **Lưu và gửi thử**. Máy chủ kiểm tài khoản gửi tin có trong nhóm, gửi ngay một tin thử, đạt mới lưu. Dùng được ngay, không
  phải khởi động lại gì.
- Cả nền tảng lẫn các trang CI/CD cũ (stg-deploy, dnso-stg, tvc-stg, thuy-san-stg, xang-dau-stg, futuretech-stg) đọc chung
  `D:/DMST/cicd-chung/bao-nhom.json` (khoá `<dự án>/<môi trường>`) ở mỗi lượt gửi; môi trường chưa dán link thì trang cũ
  dùng `DNSO_*` trong `secrets.json` riêng như trước ([platform/bao-nhom.ts](platform/bao-nhom.ts)).
- Khoá API + người được thay mặt dùng chung một lần ở `D:/DMST/cicd-chung/secrets.json`
  (`DNSO_URL`, `DNSO_API_KEY`, `DNSO_THAY_MAT`; chỉ user Windows đọc). Người được thay mặt phải là thành viên nhóm.

## dnso-stg

Trang CI/CD staging cho DNSO (KHCN-Thanh-Hoa/doanhnghiepso): https://stg-deploy-dnso.senow.tech

- Chạy trên PC quản trị (Windows, Bun, Docker Desktop, SSH tới `DMST_05` qua Tailscale, cloudflared), cổng 8097,
  thư mục làm việc `D:\DMST\dnso-stg-work`, Scheduled Task `dnso-stg`. Độc lập với stg-deploy (chỉ dùng chung `app.css`).
- **CI**: mỗi push vào `staging` hoặc `main` (`AUTO_CHECK_BRANCHES`) tự chạy Kiểm tra trong container dùng một lần
  ([dnso-stg/kiem-tra.ts](dnso-stg/kiem-tra.ts)): `bun install`, dựng CSDL kiểm thử (Postgres phụ, `kiem-thu:csdl`),
  `typecheck`, `kiem-thu:don-vi`, `kiem-thu:ten-mien`, `build`. Mã nạp bằng `git archive` cả kho, không chạm bí mật của PC.
- **CD**: commit đầu `staging` qua kiểm tra thì tự Build & deploy (`AUTO_DEPLOY=0` để tắt): PC dựng ảnh `dnso-web`,
  `dnso-worker` (thẻ = 8 ký tự sha) từ `git archive <sha>:app`, `docker save | ssh DMST_05 docker load`, chép
  `trien-khai/` của chính commit đó vào `/opt/dnso-staging` (tệp `.env*` không nằm trong git nên không bị đè), rồi chạy
  `trien-khai.sh <thẻ>`: migrate → dựng màu web đang tắt → chờ lành → dừng êm màu cũ → dựng lại worker. Sau đó kiểm
  `/suc-khoe` qua cổng vào và dọn ảnh cũ (giữ `KEEP_TAGS` = 6 thẻ để quay lui).
- **Đổi bản**: chạy lại một thẻ còn trên máy staging (quay lui, mặc định không migrate).
- Báo nhóm Nhắn tin DNSO một tin kết quả mỗi lượt triển khai khi `secrets.json` có `DNSO_API_KEY`, `DNSO_THAY_MAT`,
  `DNSO_NHOM_ID`.

Cài (hoặc cài lại Scheduled Task):

```powershell
powershell -ExecutionPolicy Bypass -File dnso-stg\start.ps1 -Install
```

Máy staging `DMST_05` (`/opt/dnso-staging`): bộ `trien-khai/` của kho DNSO với `COMPOSE_PROFILES=csdl-tu-chay,worker,cloudflare-tunnel`,
Postgres 18 tự chạy (vai trò `postgres`/`erp`/`cds_app` như prod), Cloudflare Tunnel `dnso-staging` cho `dmst`, `az`,
`nen-tang.senow.tech`. Miền staging chính: `stg-dmst-dnso.dmst.vn`, khai là tên miền riêng `hoat_dong` của doanh nghiệp `dmst` trong `platform.ten_mien_rieng` của CSDL staging. Mật khẩu vai trò CSDL ở `/opt/dnso-staging/.mat-khau-vai-tro`.

## dnso-hf

Trang build staging DNSO lên VPS HappyFinate: https://hf-deploy-dnso.senow.tech (staging chạy ở `dmst`, `az`,
`nen-tang.senow.tech`, thư mục `/opt/dnso-staging` trên VPS). Độc lập với dnso-stg (DMST_05).

- Chạy trên PC quản trị (Windows, Bun, Git, SSH alias `HappyFinate`, cloudflared), cổng 8100, thư mục làm việc
  `D:\DMST\dnso-hf-work`, Scheduled Task `dnso-hf`, tunnel `dnso-hf-deploy` (tài khoản senow.tech).
- Dev chọn nhánh/commit (mặc định `staging`) rồi bấm **Build & deploy**. PC fetch kho DNSO từ GitHub và `git push`
  đúng commit đó vào kho trần `/opt/dnso-staging/repo.git` trên VPS (VPS không có quyền đọc kho trên GitHub). Sau đó
  **VPS tự build** bằng [dnso-hf/vps/build-tu-git.sh](dnso-hf/vps/build-tu-git.sh) (PC chép đè mỗi lượt): `git archive`
  → `bun install` + `bun run build` trong container giới hạn 1.5 CPU / 4 GB → đổi `src` → migrate → dựng lại web +
  worker → chờ `/suc-khoe` qua Traefik. Migrate lỗi hoặc bản mới không lành thì tự trả mã cũ về.
- Script chạy tách khỏi phiên SSH (`setsid nohup`, log ở `/opt/dnso-staging/nhat-ky-build/`) và giữ khoá
  `.build.lock`, nên PC rớt mạng giữa chừng không làm hỏng lượt build và hai lượt không chạy chồng nhau.
- Bản đang chạy: `/opt/dnso-staging/PHIEN_BAN`; lịch sử: `lich-su-trien-khai.log`. Một lượt khoảng 7–8 phút
  (build ~2,5 phút, migrate ~4,5 phút).
- Báo nhóm Nhắn tin DNSO khi `secrets.json` có `DNSO_API_KEY`, `DNSO_THAY_MAT`, `DNSO_NHOM_ID` (mặc định chưa bật).

```powershell
powershell -ExecutionPolicy Bypass -File dnso-hf\start.ps1 -Install
```

## tvc-stg

Trang CI/CD staging cho thi-vien-chuc (KHCN-Thanh-Hoa/thi-vien-chuc): https://stg-deploy-thi-vien-chuc.dmst.vn
→ staging https://stg-thi-vien-chuc.dmst.vn (namespace `stg-thi-vien-chuc` trên cụm k3s staging chung).

- Chạy trên PC quản trị (Windows, Bun, Docker Desktop đã đăng nhập GHCR, kubectl + `C:\Users\Admin\.kube\tmdt-staging.yaml`
  qua Tailscale, cloudflared), cổng 8102, thư mục làm việc `D:\DMST\tvc-stg-work`, Scheduled Task `tvc-stg`,
  tunnel `tvc-stg-deploy` (tài khoản dmst.vn). Đăng nhập: tên + mật khẩu chung `DEPLOY_PASSWORD` trong `secrets.json`.
- **CI**: mỗi push vào `main` (`AUTO_CHECK_BRANCHES`) tự chạy Kiểm tra trong container dùng một lần
  ([tvc-stg/kiem-tra.ts](tvc-stg/kiem-tra.ts), ảnh [tvc-stg/ci/Dockerfile](tvc-stg/ci/Dockerfile)), các nhóm song song:
  CSDL (`schema.sql` + `seed.sql` trên Postgres 16 sạch, `seed.sql` lần hai để kiểm idempotent: chỉ cảnh báo),
  Backend (`npm ci`, `prisma generate`, `npm run build`), Frontend (`npm ci`, `npm run build:uat`),
  Candidate FE (chưa đóng gói vào staging: chỉ cảnh báo).
- **CD**: commit đầu `main` qua kiểm tra thì tự Build & deploy (`AUTO_DEPLOY=0` để tắt): dựng ảnh
  `thi-vien-chuc-app:stg-<sha7>` (Dockerfile.uat) và `thi-vien-chuc-db:stg-<sha7>` (Dockerfile.db của kho, không có thì
  [tvc-stg/ci/Dockerfile.db](tvc-stg/ci/Dockerfile.db)), push GHCR, rồi `kubectl set image` + chờ rollout (không lành thì
  `rollout undo`) + kiểm `/health`.
- **CSDL** (dự án không có migration, `schema.sql` là DDL đầy đủ): băm git của `schema.sql`/`seed.sql` đang chạy ghi ở
  annotation `dmst-cicd/schema`, `dmst-cicd/seed` của StatefulSet `db`.
  - **Làm lại CSDL**: dừng app, `DROP DATABASE … WITH (FORCE)` + `CREATE DATABASE` (database mới), chạy `schema.sql`
    → migration (`database/YYYYMMDD_*.sql`, `database/migrations/*.sql`, theo thứ tự tên) → `seed.sql` (mất dữ liệu
    staging). Bấm tay có bật "Làm lại CSDL" thì luôn làm lại (kể cả khi `schema.sql` không đổi); `schema.sql` đổi thì
    bắt buộc bật. Lượt tự động chỉ làm lại khi `schema.sql` đổi và `AUTO_RESET_DB=1` (mặc định), `AUTO_RESET_DB=0`
    thì lượt tự động dừng lại chờ người quyết.
  - chỉ `seed.sql` đổi → nạp lại `seed.sql` trong một transaction (seed phải idempotent).
- **Đổi bản**: chạy lại một thẻ đã dựng (danh sách `builds.json`), khác schema thì phải chọn làm lại CSDL.
- Manifest gốc (namespace, Deployment `app`, StatefulSet `db`, Ingress, quota, bí mật tạo tay) nằm ở `deploy/k8s/` của
  kho thi-vien-chuc; trang chỉ đổi ảnh/annotation trên các đối tượng đã có.
- Báo nhóm Nhắn tin DNSO khi `secrets.json` có `DNSO_API_KEY`, `DNSO_THAY_MAT`, `DNSO_NHOM_ID` (mặc định chưa bật).

```powershell
powershell -ExecutionPolicy Bypass -File tvc-stg\start.ps1 -Install
```

## thuy-san-stg

Trang CI/CD staging cho ql-thuy-san (KHCN-Thanh-Hoa/ql-thuy-san, Seafoods/TOMI): https://stg-deploy-thuy-san.dmst.vn
→ staging https://stg-thuy-san.dmst.vn (namespace `stg-thuy-san` trên cụm k3s staging chung, pod api/web trên `tt-dmst-03`).

- Chạy trên PC quản trị (Windows, Bun, Docker Desktop, kubectl + `C:\Users\Admin\.kube\tmdt-staging.yaml` qua Tailscale,
  SSH alias `DMST_03` có `sudo -n k3s`, cloudflared), cổng 8104, thư mục làm việc `D:\DMST\thuy-san-stg-work`, Scheduled
  Task `thuy-san-stg`, tunnel `thuy-san-stg-deploy` (tài khoản dmst.vn). Đăng nhập: tên + mật khẩu chung
  `DEPLOY_PASSWORD` trong `secrets.json`.
- **CI**: mỗi push vào `main` (`AUTO_CHECK_BRANCHES`) tự chạy Kiểm tra trong container dùng một lần
  ([thuy-san-stg/kiem-tra.ts](thuy-san-stg/kiem-tra.ts), ảnh [thuy-san-stg/ci/Dockerfile](thuy-san-stg/ci/Dockerfile)):
  `npm ci` trước, rồi song song API (typecheck, `nest build`, migration TypeORM trên Postgres 17 sạch, chạy lần hai phải
  "No migrations are pending", prettier chỉ cảnh báo) và Web (typecheck, oxlint, vitest, build). Khoảng 1 phút.
- **CD**: commit đầu `main` qua kiểm tra thì tự Build & deploy (`AUTO_DEPLOY=0` để tắt). Dự án **không dùng registry**:
  dựng `seafoods-api:stg-<sha7>`, `seafoods-web:stg-<sha7>` từ `deploy/docker/*.Dockerfile` của commit (`git archive`), nạp
  thẳng vào containerd của DMST_03 (`docker save | gzip | ssh DMST_03 'gunzip | sudo -n k3s ctr -n k8s.io images import -'`,
  máy đã có thì bỏ qua), rồi `kubectl set image` Deployment `api` (initContainer `migrate` + `api` cùng ảnh: migration chạy
  trước khi api mới nhận truy cập) → chờ rollout → Deployment `web` → chờ rollout. Không lành thì `rollout undo` cả hai
  (migration đã chạy không được hoàn tác). Kiểm `/api/v1/health/ready`, dọn ảnh cũ trên DMST_03 (giữ `KEEP_TAGS` = 6 thẻ).
  Một lượt khoảng 5 phút (dựng ~2,5 phút, nạp ảnh ~2,5 phút).
- **Đổi bản**: chạy lại một thẻ còn đủ ảnh trên DMST_03 (kể cả thẻ dựng tay theo runbook của kho).
- Manifest gốc và Secret `app-secrets`: `deploy/k8s/staging/`, `deploy/README.md` của kho ql-thuy-san; trang chỉ đổi
  ảnh/annotation trên các đối tượng đã có.
- Báo nhóm Nhắn tin DNSO khi `secrets.json` có `DNSO_API_KEY`, `DNSO_THAY_MAT`, `DNSO_NHOM_ID` (mặc định chưa bật).
- Nền tảng chung: dự án `thuy-san` trong [platform/projects.ts](platform/projects.ts), adapter mới
  [platform/adapters/k8s-ctr.ts](platform/adapters/k8s-ctr.ts) (ảnh nạp thẳng containerd, nhiều Deployment) + giao diện
  [platform/web/k8s-ctr.js](platform/web/k8s-ctr.js). Ở bản xem trước nó đọc kết quả CI của trang riêng này.

```powershell
powershell -ExecutionPolicy Bypass -File thuy-san-stg\start.ps1 -Install
```

## xang-dau-stg

Trang CI/CD staging cho HTPetro (KHCN-Thanh-Hoa/ql-xang-dau, quản lý chuỗi cây xăng): https://stg-deploy-xang-dau.dmst.vn
→ staging https://htpetro.dmst.vn (namespace `stg-xang-dau` trên cụm k3s staging chung, pod api/worker/web trên `tt-dmst-03`).

- Chạy trên PC quản trị (Windows, Bun, Docker Desktop, kubectl + `C:\Users\Admin\.kube\tmdt-staging.yaml` qua Tailscale,
  SSH alias `DMST_03` có `sudo -n k3s`, cloudflared), cổng 8106, thư mục làm việc `D:\DMST\xang-dau-stg-work`, Scheduled
  Task `xang-dau-stg`, tunnel `xang-dau-stg-deploy` (tài khoản dmst.vn). Đăng nhập: tên + mật khẩu chung
  `DEPLOY_PASSWORD` trong `secrets.json`.
- **CI**: mỗi push vào `main` (`AUTO_CHECK_BRANCHES`) tự chạy Kiểm tra trong container dùng một lần
  ([xang-dau-stg/kiem-tra.ts](xang-dau-stg/kiem-tra.ts), ảnh [xang-dau-stg/ci/Dockerfile](xang-dau-stg/ci/Dockerfile)):
  `npm ci` trước, rồi song song API (các bước của `.github/workflows/api.yml` trong kho: prisma generate, eslint, prettier,
  typecheck, build, jest, e2e trên Postgres 16; thêm `prisma migrate deploy` + `npm run seed` trên CSDL trống, chạy lần hai
  phải không còn migration nào và seed không lỗi) và Web (oxlint, build). Playwright không chạy ở đây.
- **CD**: commit đầu `main` qua kiểm tra thì tự Build & deploy (`AUTO_DEPLOY=0` để tắt). Không dùng registry: dựng
  `htpetro-api:stg-<sha7>` (`apps/api/Dockerfile`) và `htpetro-web:stg-<sha7>` (`infra/web.Dockerfile`) từ mã của commit
  giải nén ra thư mục tạm (để `infra/web.Dockerfile.dockerignore` có hiệu lực), nạp thẳng vào containerd của DMST_03, rồi
  `kubectl set image` lần lượt Deployment `api` (initContainer `migrate` chạy migration + seed trước khi api nhận truy cập),
  `worker` (cùng ảnh api) và `web`, mỗi bước chờ rollout. Không lành thì `rollout undo` các Deployment đã đổi (migration đã
  chạy không được hoàn tác). Kiểm `/api/v1/health/ready`, dọn ảnh cũ trên DMST_03 (giữ `KEEP_TAGS` = 6 thẻ).
- **Đổi bản**: chạy lại một thẻ còn đủ ảnh trên DMST_03 (kể cả thẻ dựng tay theo `infra/k8s/README.md` của kho).
- Manifest gốc và Secret `app-secrets`: `infra/k8s/staging/`, `infra/k8s/README.md` của kho ql-xang-dau; trang chỉ đổi
  ảnh/annotation trên các đối tượng đã có.
- Nền tảng chung: dự án `xang-dau` trong [platform/projects.ts](platform/projects.ts) (adapter `k8s-ctr`, thêm tuỳ chọn ảnh
  `dirContext` và `webRoot`). Ở bản xem trước nó đọc kết quả CI của trang riêng này.

```powershell
powershell -ExecutionPolicy Bypass -File xang-dau-stg\start.ps1 -Install
```

## futuretech-stg

Trang CI/CD staging cho FutureTech (KHCN-Thanh-Hoa/futuretech-cds, quản lý trung tâm: CRM tuyển sinh, LMS):
https://stg-deploy-futuretech.dmst.vn → staging https://stg-futuretech.dmst.vn (namespace `stg-futuretech` trên cụm k3s staging
chung, mọi pod trên `sangd-stg-01`). Dựng theo khuôn xang-dau-stg; khác: không có worker, có Redis, Postgres 18.

- Chạy trên PC quản trị (Windows, Bun, Docker Desktop, kubectl + `C:\Users\Admin\.kube\tmdt-staging.yaml` qua Tailscale,
  SSH alias `SANGD_STG_01` có `sudo -n k3s`, cloudflared), cổng 8108, thư mục làm việc `D:\DMST\futuretech-stg-work`,
  Scheduled Task `futuretech-stg`, tunnel `futuretech-stg-deploy` (tài khoản dmst.vn). Đăng nhập: tên + mật khẩu chung
  `DEPLOY_PASSWORD` trong `secrets.json` (tự sinh lần chạy đầu).
- **CI**: mỗi push vào `main` tự chạy Kiểm tra trong container dùng một lần ([futuretech-stg/kiem-tra.ts](futuretech-stg/kiem-tra.ts)):
  `npm ci` trước, rồi song song API (prisma generate, eslint, typecheck, build, migration trên Postgres 18 sạch hai lần, seed
  hai lần; prettier chỉ cảnh báo) và Web (oxlint, build). Kho chưa có kiểm thử tự động (jest/e2e) nên không có bước đó.
- **CD**: commit đầu `main` qua kiểm tra thì tự Build & deploy (`AUTO_DEPLOY=0` để tắt): dựng `futuretech-api:stg-<sha7>`
  (`apps/api/Dockerfile`), `futuretech-web:stg-<sha7>` (`infra/web.Dockerfile`) từ mã của commit giải nén ra thư mục tạm, nạp
  thẳng vào containerd của SANGD_STG_01, rồi `kubectl set image` Deployment `api` (initContainer `migrate` chạy
  `prisma migrate deploy && prisma db seed`) → chờ rollout → Deployment `web` → chờ rollout. Không lành thì `rollout undo`
  (migration đã chạy không được hoàn tác). Kiểm `/api/health`, dọn ảnh cũ trên SANGD_STG_01 (giữ `KEEP_TAGS` = 6 thẻ).
- **Đổi bản**: chạy lại một thẻ còn đủ ảnh trên SANGD_STG_01.
- Manifest gốc và Secret `app-secrets`: `infra/k8s/staging/`, `infra/k8s/README.md` của kho futuretech-cds; trang chỉ đổi
  ảnh/annotation trên các đối tượng đã có.
- Nền tảng chung: dự án `futuretech` trong [platform/projects.ts](platform/projects.ts) (adapter `k8s-ctr`).

```powershell
powershell -ExecutionPolicy Bypass -File futuretech-stg\start.ps1 -Install
```

## stg-deploy

Trang build/deploy staging cho Sàn TMĐT: https://stg-deploy-sangiaodich.dmst.vn

- Chạy trên PC quản trị (Windows, Bun, Docker Desktop, kubectl qua Tailscale, cloudflared), không chạy trong cụm.
- Dev chọn nhánh/commit rồi bấm **Chạy kiểm tra** (CI): chạy lại đúng các job của `.github/workflows/ci.yml`
  (route-cu, quet-vitu; backend: tsc, OpenAPI, api-client, kiểm thử hợp đồng v1, jest; phone, manage, seller-center:
  tsc + build) trong container Docker dùng một lần ([stg-deploy/checks.ts](stg-deploy/checks.ts),
  [stg-deploy/ci/Dockerfile](stg-deploy/ci/Dockerfile)). Mã nạp bằng `git archive`, không chạm bí mật của PC.
- Mỗi lần push (bất kỳ nhánh nào của 5-san-tmdt) trang tự chạy kiểm tra cho commit đầu nhánh, người chạy
  "Tự động (push)". Trang dò GitHub mỗi 60 giây (`AUTO_CHECK_SEC`, 0 = tắt), mốc đầu nhánh lưu ở
  `D:\DMST\stg-deploy-work\auto-check.json`. Push liên tiếp vào một nhánh thì chỉ commit mới nhất được kiểm tra.
- Nút **Build** chỉ mở khi commit đang chọn đã qua kiểm tra (server cũng chặn). Build: PC build ảnh từ đúng commit đã
  kiểm, quét Trivy (backend, web: chặn lỗ hổng CRITICAL đã có bản vá), push GHCR, commit đổi `newTag` trong
  `ecommerce-monorepo/deploy/k8s/clusters/staging/kustomization.yaml` vào nhánh `staging`, rồi gọi Flux áp ngay.
- Sửa `ci.yml` bên repo ứng dụng thì sửa `GROUPS` trong `checks.ts` cho khớp.
- Hoặc **Deploy** một thẻ ảnh đã có trên GHCR.

Mã chạy thẳng từ clone `D:\DMST\stg-deploy-work\cicd` theo `origin/main`. Sửa trang = commit + push `main`; trang tự
khởi động lại với mã mới trong khoảng 2 phút, hoặc ngay khi có người bấm Build/Deploy.

Cài (hoặc cài lại Scheduled Task):

```powershell
powershell -ExecutionPolicy Bypass -File stg-deploy\start.ps1 -Install
```

Chi tiết cấu hình, thư mục làm việc và bí mật: phần đầu [stg-deploy/start.ps1](stg-deploy/start.ps1) và
[stg-deploy/server.ts](stg-deploy/server.ts).

Lịch sử trước khi tách nằm ở `ecommerce-monorepo/deploy/stg-deploy` của repo 5-san-tmdt (đã giữ lại khi tách).
