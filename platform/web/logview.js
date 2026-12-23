"use strict";
// Xem log service trên server, dùng chung cho mọi trang môi trường (web/<kind>.js gọi openLogView). Nạp SAU <kind>.js và
// dùng các hàm chung của nó ($, esc, api, openDlg, ICON, BASE nếu có). Các trang riêng cũ (stg-deploy, dnso-stg, ...) cũng nạp
// tệp này (/logview.js) với app.js của chúng. Server: GET <base>/api/logs (platform/adapters/logs.ts).
// Tuỳ chọn: số dòng, khoảng thời gian, pod, container (gồm initContainer), lần chạy trước, lọc chữ, tự cập nhật, tải về.
const LV_LINES = [["200", "200 dòng"], ["1000", "1 000 dòng"], ["5000", "5 000 dòng"], ["20000", "20 000 dòng"], ["all", "Tất cả"]];
const LV_SINCE = [["", "Mọi lúc"], ["15m", "15 phút qua"], ["1h", "1 giờ qua"], ["6h", "6 giờ qua"], ["24h", "24 giờ qua"], ["3d", "3 ngày qua"], ["7d", "7 ngày qua"]];
const LV_SHOW = 5000; // số dòng tối đa vẽ ra trang (tải về vẫn đủ)
const LV_BAD = /\b(error|exception|fatal|panic|unhandled|ECONNREFUSED)\b|✗|"level":\s*50|"level":\s*60|"level":"(error|fatal)"|\bERROR\b|\[ERROR\]|\s(ERR|ERROR)\s/i;
const LV_WARN = /\bwarn(ing)?\b|"level":\s*40|"level":"warn"/i;
let LV = null;

function openLogView(svc, title, init = {}) {
  if (LV?.timer) clearInterval(LV.timer);
  LV = { svc, title, o: { lines: "1000", since: "", pod: init.pod || "", container: "", previous: false }, q: "", follow: false, r: null, timer: null, seq: 0 };
  const sel = (id, opts, v) => '<select id="' + id + '">' + opts.map(([k, t]) => '<option value="' + esc(k) + '"' + (k === v ? " selected" : "") + ">" + esc(t) + "</option>").join("") + "</select>";
  openDlg(esc(title) + ' <span class="muted light">· log</span>',
    '<div class="logbar">'
      + sel("lv-lines", LV_LINES, LV.o.lines) + sel("lv-since", LV_SINCE, LV.o.since)
      + '<select id="lv-pod" hidden></select><select id="lv-ctr" hidden></select>'
      + '<input id="lv-q" type="search" placeholder="Lọc dòng chứa… (Enter)" spellcheck="false">'
      + '<label class="lv-chk"><input type="checkbox" id="lv-bad"> Chỉ lỗi</label>'
      + "</div>"
      + '<pre class="term" id="lv-out"><span class="l-dim">Đang tải…</span></pre>',
    '<span class="muted push-left" id="lv-info"></span>'
      + '<label class="lv-chk" id="lv-prev-w"><input type="checkbox" id="lv-prev"> Lần chạy trước (sau crash)</label>'
      + '<label class="lv-chk"><input type="checkbox" id="lv-follow"> Tự cập nhật</label>'
      + '<button class="btn btn-sm btn-ghost" id="lv-dl">Tải về</button>'
      + '<button class="btn btn-sm" id="lv-reload">' + ICON.restart + "Tải lại</button>",
    { wide: true, term: true });
  $("#dlg").classList.add("logdlg");
  const reload = () => lvLoad();
  $("#lv-lines").onchange = (e) => { LV.o.lines = e.target.value; reload(); };
  $("#lv-since").onchange = (e) => { LV.o.since = e.target.value; reload(); };
  $("#lv-pod").onchange = (e) => { LV.o.pod = e.target.value; LV.o.container = ""; reload(); };
  $("#lv-ctr").onchange = (e) => { LV.o.container = e.target.value; reload(); };
  $("#lv-prev").onchange = (e) => { LV.o.previous = e.target.checked; reload(); };
  $("#lv-q").oninput = () => { clearTimeout(LV.qt); LV.qt = setTimeout(() => { LV.q = $("#lv-q").value; lvRender(); }, 250); };
  $("#lv-q").onkeydown = (e) => { if (e.key === "Enter") { LV.q = e.target.value; lvRender(); } };
  $("#lv-bad").onchange = () => lvRender();
  $("#lv-reload").onclick = reload;
  $("#lv-dl").onclick = lvDownload;
  $("#lv-follow").onchange = (e) => {
    clearInterval(LV.timer); LV.timer = null;
    if (e.target.checked) LV.timer = setInterval(() => { if (!$("#dlg").open || !$("#lv-out")) { clearInterval(LV.timer); return; } lvLoad(true); }, 5000);
  };
  reload();
}

async function lvLoad(quiet) {
  const me = ++LV.seq;
  const o = LV.o;
  const qs = new URLSearchParams({ svc: LV.svc, lines: o.lines });
  if (o.since) qs.set("since", o.since);
  if (o.pod) qs.set("pod", o.pod);
  if (o.container) qs.set("container", o.container);
  if (o.previous) qs.set("previous", "1");
  if (!quiet) { $("#lv-out").innerHTML = '<span class="l-dim">Đang tải…</span>'; $("#lv-info").textContent = ""; }
  try {
    const r = await api("/api/logs?" + qs);
    if (me !== LV.seq || !$("#lv-out")) return;
    LV.r = r;
    const pods = r.pods || [], ctrs = r.containers || [];
    const ps = $("#lv-pod"), cs = $("#lv-ctr");
    ps.hidden = pods.length < 2;
    ps.innerHTML = pods.map((p) => '<option value="' + esc(p) + '"' + (p === r.pod ? " selected" : "") + ">Pod " + esc(p) + "</option>").join("");
    cs.hidden = ctrs.length < 2;
    cs.innerHTML = ctrs.map((c) => '<option value="' + esc(c) + '"' + (c === r.container ? " selected" : "") + ">Container " + esc(c) + "</option>").join("");
    $("#lv-prev-w").hidden = !!r.noPrevious;
    lvRender(quiet);
  } catch (e) {
    if (me !== LV.seq || !$("#lv-out")) return;
    $("#lv-out").innerHTML = '<span class="l-bad">' + esc(e.message) + "</span>";
  }
}

function lvLines() {
  const all = (LV.r?.text || "").replace(/\n$/, "").split("\n").map((l) => l.replace(/^(.*?\|\s+)?(\d{4}-\d\d-\d\dT[\d:]+)\.\d+Z /, "$1$2 "));
  const q = LV.q.trim().toLowerCase(), bad = $("#lv-bad")?.checked;
  return { all, shown: all.filter((l) => (!q || l.toLowerCase().includes(q)) && (!bad || LV_BAD.test(l))) };
}

function lvRender(keepScroll) {
  const out = $("#lv-out"), body = $("#dlg-body");
  if (!out || !LV.r) return;
  const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
  const { all, shown } = lvLines();
  const view = shown.slice(-LV_SHOW);
  const q = LV.q.trim();
  const hl = (s) => {
    if (!q) return esc(s);
    const i = s.toLowerCase().indexOf(q.toLowerCase());
    return i < 0 ? esc(s) : esc(s.slice(0, i)) + "<mark>" + esc(s.slice(i, i + q.length)) + "</mark>" + esc(s.slice(i + q.length));
  };
  const empty = !LV.r.text?.trim();
  out.innerHTML = (shown.length > view.length ? '<span class="l-dim">… ' + (shown.length - view.length).toLocaleString("vi") + " dòng trước đó không hiện, bấm Tải về để xem đủ</span>\n" : "")
    + (empty ? '<span class="l-dim">(không có log' + (LV.o.since ? " trong khoảng này" : "") + ")</span>"
      : view.length ? view.map((l) => { const c = LV_BAD.test(l) ? "l-bad" : LV_WARN.test(l) ? "l-warn" : ""; return c ? '<span class="' + c + '">' + hl(l) + "</span>" : hl(l); }).join("\n")
      : '<span class="l-dim">Không dòng nào khớp bộ lọc.</span>');
  const n = (x) => x.toLocaleString("vi");
  $("#lv-info").textContent = (LV.r.svc || "") + " · " + (shown.length === all.length ? n(all.length) + " dòng" : n(shown.length) + "/" + n(all.length) + " dòng")
    + (LV.r.truncated ? " · đã cắt, chỉ giữ phần cuối" : "") + (LV.timer ? " · tự cập nhật 5 giây" : "");
  if (!keepScroll || atEnd) body.scrollTop = body.scrollHeight;
}

function lvDownload() {
  if (!LV?.r) return;
  const { all, shown } = lvLines();
  const lines = shown.length === all.length ? (LV.r.text || "") : shown.join("\n") + "\n";
  const proj = typeof BASE === "string" && BASE ? BASE.split("/").filter(Boolean).slice(1).join("-") : location.hostname.split(".")[0];
  const t = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const name = [proj, LV.svc, LV.r.pod && LV.r.pod !== LV.r.svc ? String(LV.r.pod).replace(/^pod\//, "") : "", LV.r.container || "", t].filter(Boolean).join("_").replace(/[^\w.-]+/g, "-") + ".log";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([lines], { type: "text/plain;charset=utf-8" }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
