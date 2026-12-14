# Môi trường chạy Kiểm tra (CI) của nền tảng (platform/projects.ts, dự án thuy-san): cùng bản Node với deploy/docker/*.Dockerfile của kho ql-thuy-san
# (node:24-bookworm-slim), thêm git và psql (chờ CSDL kiểm thử). Mỗi lượt kiểm tra là một container dùng một lần, mã nạp
# bằng git archive (không mount thư mục của PC, không bí mật). Đổi tệp này: ci.ts tự build lại ảnh (thẻ theo băm).
FROM node:24-bookworm-slim
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates postgresql-client tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /w
ENV LANG=C.UTF-8 TZ=Asia/Ho_Chi_Minh CI=true NPM_CONFIG_UPDATE_NOTIFIER=false \
    PGHOST=127.0.0.1 PGPORT=5432 PGUSER=seafoods_ci PGPASSWORD=seafoods_ci PGDATABASE=seafoods_ci
WORKDIR /w
CMD ["sleep", "infinity"]
