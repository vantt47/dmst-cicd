// Chặn `git fetch` treo vô hạn (dùng chung cho nền tảng và các trang cũ; tệp này không được có tác dụng phụ khi import).
// 29/12/2026: ssh tới GitHub đứt ngầm, fetch của stg-deploy và tvc-stg treo mãi nên trang ngừng tự kiểm tra khi có push.
// Trên Windows git chạy thành cây git -> git.exe -> ssh: chỉ dừng tiến trình đầu thì ssh vẫn giữ stdout/stderr và
// run() vẫn chờ, nên quá hạn phải dừng cả cây (taskkill /T).
export const HAN_FETCH_MS = 180_000;

type TienTrinh = { pid: number; exited: Promise<number>; kill: () => void };

// Trả về hàm cho biết lý do nếu lệnh đã bị dừng vì quá hạn ("" nếu không). Lệnh không phải git fetch thì không giới hạn.
export function chanTreo(cmd: string[], p: TienTrinh, ms = HAN_FETCH_MS): () => string {
  if (cmd[0] !== "git" || !cmd.includes("fetch")) return () => "";
  let lyDo = "";
  const t = setTimeout(() => {
    lyDo = `git fetch quá ${Math.round(ms / 1000)} giây không xong, đã dừng (mạng tới GitHub treo?)`;
    if (process.platform === "win32") Bun.spawn(["taskkill", "/PID", String(p.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    else p.kill();
  }, ms);
  p.exited.finally(() => clearTimeout(t));
  return () => lyDo;
}
