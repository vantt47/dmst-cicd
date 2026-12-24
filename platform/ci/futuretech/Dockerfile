# Môi trường chạy Kiểm tra (CI) của nền tảng (platform/projects.ts, dự án futuretech): cùng bản Node với apps/api/Dockerfile và infra/web.Dockerfile của kho
# futuretech-cds (node:22-bookworm-slim), thêm git, openssl (Prisma) và psql (chờ CSDL kiểm thử). Mỗi lượt kiểm tra là một
# container dùng một lần, mã nạp bằng git archive (không mount thư mục của PC, không bí mật). Đổi tệp này: ci.ts tự
# build lại ảnh (thẻ theo băm).
FROM node:22-bookworm-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates openssl postgresql-client tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /w
ENV LANG=C.UTF-8 TZ=Asia/Ho_Chi_Minh CI=true NPM_CONFIG_UPDATE_NOTIFIER=false PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=ci-only-password PGDATABASE=postgres
WORKDIR /w
CMD ["sleep", "infinity"]
