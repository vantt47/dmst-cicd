"use strict";
// Nút "Dump DB" ở tiêu đề khung service của mọi trang môi trường: dump CSDL ở server (chạy nền), xong thì tự tải tệp .sql.gz về máy.
// Chỉ hiện khi môi trường có khai CSDL và người dùng có quyền "Dump CSDL"; server vẫn kiểm quyền.
(() => {
  const BASE = document.body.dataset.base, cho = document.getElementById("services")?.closest(".panel")?.querySelector(".panel-h");
  if (!BASE || !cho) return;
  const URL_API = BASE + "/api/db-dump";
  const co = (n) => (n < 1048576 ? Math.round(n / 1024) + " KB" : (n / 1048576).toFixed(1) + " MB");
  const thongBao = (msg, xau) => {
    const t = document.createElement("div");
    t.className = "toast" + (xau ? " bad" : "");
    t.textContent = msg;
    document.getElementById("toasts")?.append(t);
    setTimeout(() => t.remove(), xau ? 10000 : 6000);
  };
  async function api(method) {
    const r = await fetch(URL_API, { method });
    if (r.status === 401) { location.reload(); throw new Error("Hết phiên đăng nhập"); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Lỗi " + r.status);
    return j;
  }

  const nut = document.createElement("button");
  nut.className = "btn btn-sm push-right dump-btn";
  nut.id = "db-dump";
  nut.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3ZM4 6v12c0 1.7 3.6 3 8 3M20 6v5M4 12c0 1.7 3.6 3 8 3M18 14v7M15 18l3 3 3-3"/></svg><span class="dump-btn-t"></span>';
  const chu = nut.querySelector("span");
  const ve = (t, dang) => {
    chu.textContent = t;
    nut.disabled = dang;
    nut.classList.toggle("dang", dang);
    nut.setAttribute("aria-label", t);
  };
  const nghi = () => ve("Dump DB", false);

  function tai(d) {
    const a = document.createElement("a");
    a.href = URL_API + "/file?id=" + encodeURIComponent(d.id);
    a.download = d.file;
    document.body.append(a);
    a.click();
    a.remove();
    thongBao(`Đã dump xong (${co(d.bytes)}), đang tải ${d.file}`);
  }
  async function theoDoi(id) {
    let loi = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      let d;
      try { d = (await api("GET")).dump; loi = 0; }
      catch (e) { if (++loi < 5) continue; nghi(); return thongBao("Không xem được trạng thái dump: " + e.message, true); }
      if (!d || d.id !== id) { nghi(); return thongBao("Lượt dump đã bị huỷ (trang vừa khởi động lại?), bấm lại.", true); }
      if (d.status === "running") { ve("Đang dump… " + co(d.bytes), true); continue; }
      nghi();
      return d.status === "ok" ? tai(d) : thongBao("Dump CSDL lỗi: " + d.error, true);
    }
  }
  nut.addEventListener("click", async () => {
    ve("Đang dump…", true);
    try { await theoDoi((await api("POST")).dump.id); }
    catch (e) { nghi(); thongBao(e.message, true); }
  });
  api("GET").then((s) => {
    if (!s.duocDump) return;
    nut.title = `Dump CSDL ${s.csdl} ra tệp .sql.gz và tải về máy. Tệp chứa dữ liệu của môi trường này, giữ cẩn thận.`;
    nghi();
    cho.insertBefore(nut, cho.querySelector(".push-right")); // trước nút "Đổi bản" nếu có
  }, () => {});
})();
