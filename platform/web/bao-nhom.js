"use strict";
// Ô "Báo nhóm Doanh nghiệp số" ở cột phải mọi trang môi trường: dán link nhóm Nhắn tin DNSO là xong (server kiểm tài
// khoản gửi tin có trong nhóm, gửi ngay một tin thử rồi mới lưu). Sửa được khi có quyền "Gán quyền trong dự án"; server vẫn kiểm quyền.
(() => {
  const BASE = document.body.dataset.base;
  const side = document.querySelector(".col-side");
  if (!BASE || !side) return;
  const e = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const ngay = (t) => (t ? new Date(t).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" }) : "");
  const thongBao = (msg, xau) => {
    const t = document.createElement("div");
    t.className = "toast" + (xau ? " bad" : "");
    t.textContent = msg;
    document.getElementById("toasts")?.append(t);
    setTimeout(() => t.remove(), xau ? 10000 : 6000);
  };
  async function api(body) {
    const r = await fetch(BASE + "/api/bao-nhom", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
    if (r.status === 401) { location.reload(); throw new Error("Hết phiên đăng nhập"); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Lỗi " + r.status);
    return j;
  }

  const box = document.createElement("section");
  box.className = "panel bao-nhom";
  box.hidden = true;
  side.append(box);
  let S = null, loi = "";

  function ve() {
    if (!S || !S.coTheBao) { box.hidden = true; return; }
    box.hidden = false;
    const n = S.nhom;
    box.innerHTML = `<div class="panel-h"><h2>Báo nhóm Doanh nghiệp số</h2></div><div class="panel-b">
      ${n ? `<div class="bn-dang">Đang báo vào nhóm <a href="${e(n.link)}" target="_blank" rel="noopener">${e(n.ten || "nhóm")}</a></div>
        <div class="muted bn-nho">Đặt bởi ${e(n.nguoi)} lúc ${e(ngay(n.luc))}. Mỗi lượt triển khai xong gửi một tin kết quả.</div>`
      : `<div class="muted bn-nho">Chưa báo nhóm nào.${S.sua ? " Dán link nhóm Nhắn tin bên dưới để mỗi lượt triển khai xong tự gửi kết quả vào nhóm." : ""}</div>`}
      ${!S.coKhoa ? `<div class="alert alert-warn mt-12">Máy chủ CI/CD chưa có khoá API Doanh nghiệp số, nhờ quản trị hệ thống thêm.</div>` : ""}
      ${S.sua && S.coKhoa ? `<div class="bn-form">
        <input id="bn-link" placeholder="https://dmst.dnso.vn/nhan-tin/…" autocomplete="off" spellcheck="false" value="">
        <div class="bn-nut"><button class="btn btn-primary btn-sm" id="bn-luu">${n ? "Đổi nhóm" : "Lưu và gửi thử"}</button>
        ${n ? `<button class="btn btn-ghost btn-sm" id="bn-tat">Tắt báo nhóm</button>` : ""}</div>
        <div class="muted bn-nho">Mở nhóm trên Doanh nghiệp số, sao chép địa chỉ trên thanh trình duyệt rồi dán vào. Tin gửi thay mặt ${e(S.taiKhoan)}, tài khoản này phải ở trong nhóm.</div>
      </div>` : ""}
      ${loi ? `<div class="alert alert-bad mt-12">${e(loi)}</div>` : ""}
    </div>`;
    const nut = box.querySelector("#bn-luu"), o = box.querySelector("#bn-link");
    nut?.addEventListener("click", () => gui(o.value, nut));
    o?.addEventListener("keydown", (ev) => { if (ev.key === "Enter") gui(o.value, nut); });
    box.querySelector("#bn-tat")?.addEventListener("click", (ev) => {
      if (confirm("Tắt báo nhóm? Các lượt triển khai sau sẽ không gửi tin vào nhóm nữa.")) gui("", ev.currentTarget);
    });
  }
  async function gui(link, nut) {
    link = link.trim();
    if (nut) { nut.disabled = true; nut.textContent = link ? "Đang kiểm và gửi thử…" : "Đang tắt…"; }
    loi = "";
    try {
      const r = await api({ link });
      S.nhom = r.nhom;
      thongBao(!link ? "Đã tắt báo nhóm."
        : r.choDuyet ? `Đã lưu nhóm "${r.nhom.ten}". Tin thử đang chờ người duyệt bên Doanh nghiệp số.`
        : `Đã lưu nhóm "${r.nhom.ten}" và gửi tin thử vào nhóm.`);
    } catch (err) { loi = err.message; }
    ve();
  }
  api().then((j) => { S = j; ve(); }, () => {});
})();
