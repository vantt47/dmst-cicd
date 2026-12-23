// Báo nhóm Doanh nghiệp số (Nhắn tin DNSO của công ty DMST, https://dmst.dnso.vn): dùng chung cho nền tảng cicd.dmst.vn
// và các trang CI/CD cũ (stg-deploy, dnso-stg, tvc-stg...). Không phụ thuộc phần nào khác của nền tảng.
//
//   - Khoá API + người được thay mặt (tài khoản gửi tin, phải ở trong nhóm) đặt MỘT lần cho mọi dự án: D:/DMST/cicd-chung/secrets.json
//     { DNSO_URL?, DNSO_API_KEY, DNSO_THAY_MAT } (chỉ user Windows đọc). Không bao giờ in ra log hay trả qua API.
//   - Mỗi môi trường chỉ cần DÁN LINK NHÓM (trang môi trường trên cicd.dmst.vn): lấy mã nhóm (uuid) trong link, kiểm tài
//     khoản gửi tin có trong nhóm, gửi ngay một tin thử, rồi lưu vào D:/DMST/cicd-chung/bao-nhom.json theo khoá "<dự án>/<môi trường>".
//   - Mỗi lượt gửi đọc lại hai tệp trên nên dán link xong là dùng được ngay, không phải khởi động lại trang nào.
//   - Khoá API chỉ gửi tới DNSO_URL; link người dùng dán chỉ được dùng để lấy uuid, không gọi tới host trong link.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = process.env.CICD_CHUNG_DIR ?? "D:/DMST/cicd-chung";
const FILE_NHOM = join(DIR, "bao-nhom.json");
const FILE_KHOA = join(DIR, "secrets.json");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

type Log = (l: string) => void;
export type DiemBao = { url: string; key: string; thayMat: string; nhom: string };
export type NhomDaDat = { nhom: string; ten: string; link: string; nguoi: string; luc: string };

const docJson = (f: string): Record<string, any> => {
  try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}; } catch { return {}; }
};
function khoaChung() {
  const s = docJson(FILE_KHOA);
  return { url: String(s.DNSO_URL || "https://dmst.dnso.vn").replace(/\/+$/, ""), key: String(s.DNSO_API_KEY ?? ""), thayMat: String(s.DNSO_THAY_MAT ?? "") };
}
export const coKhoaChung = () => { const k = khoaChung(); return !!(k.key && k.thayMat); };
export const taiKhoanGui = () => khoaChung().thayMat; // email người được thay mặt (không phải bí mật)
export const nhomCua = (khoa: string): NhomDaDat | null => docJson(FILE_NHOM)[khoa] ?? null;
export const idTuLink = (link: string) => link.match(UUID)?.[0].toLowerCase() ?? null;

// Nơi gửi của một môi trường: nhóm đã dán link (khoá chung), không có thì cấu hình cũ của trang (secrets.json riêng).
export function dichBao(khoa: string, cu?: DiemBao): DiemBao {
  const n = nhomCua(khoa), k = khoaChung();
  if (n?.nhom && k.key && k.thayMat) return { ...k, nhom: n.nhom };
  return cu ?? { url: k.url, key: "", thayMat: "", nhom: "" };
}

// Cho trang cũ: giữ nguyên đối tượng DNSO của trang, chỉ đổi url/key/thayMat/nhom thành đọc lúc gửi qua dichBao.
export function diemBao<T extends DiemBao>(khoa: string, cu: T): T {
  const goc = { url: cu.url, key: cu.key, thayMat: cu.thayMat, nhom: cu.nhom };
  const o = { ...cu };
  for (const k of ["url", "key", "thayMat", "nhom"] as const) {
    Object.defineProperty(o, k, { get: () => dichBao(khoa, goc)[k], enumerable: true });
  }
  return o;
}

async function goi(d: DiemBao, duong: string, than?: unknown) {
  try {
    const r = await fetch(`${d.url}/api/v1/nhan-tin/${duong}`, {
      method: than === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${d.key}`, "X-Thay-Mat": d.thayMat, "Content-Type": "application/json" },
      body: than === undefined ? undefined : JSON.stringify(than), signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    let loi = text.slice(0, 300);
    try { loi = JSON.parse(text).loi ?? loi; } catch {}
    return { ma: r.status, text, loi };
  } catch (e: any) { return { ma: 0, text: "", loi: String(e?.message ?? e) }; }
}

// Đăng một thẻ vào nhóm, thử lại lỗi mạng/5xx tối đa 3 lần. Trả mã HTTP (2xx = được) hoặc ném lỗi có lời giải thích.
export async function dangThe(d: DiemBao, than: unknown): Promise<number> {
  let cuoi = "";
  for (let lan = 1; lan <= 3; lan++) {
    const r = await goi(d, `nhom/${encodeURIComponent(d.nhom)}/thong-bao`, than);
    if (r.ma >= 200 && r.ma < 300) return r.ma;
    cuoi = `HTTP ${r.ma || "lỗi mạng"}: ${r.loi}`;
    if (r.ma >= 400 && r.ma < 500) break; // sai khoá/quyền/nhóm, quá trần 20 tin/giờ: thử lại vô ích
    if (lan < 3) await Bun.sleep(lan * 3000);
  }
  throw new Error(cuoi);
}

// Báo kết quả một lượt triển khai (nền tảng). Lỗi chỉ ghi log, không ném.
export async function baoNhom(khoa: string, than: unknown, log: Log) {
  const d = dichBao(khoa);
  if (!d.key || !d.nhom) { log(`Báo nhóm Doanh nghiệp số: ${khoa} chưa dán link nhóm, bỏ qua.`); return; }
  try {
    const ma = await dangThe(d, than);
    log(ma === 202 ? "Báo nhóm Doanh nghiệp số: HTTP 202, tin chờ người duyệt." : `Báo nhóm Doanh nghiệp số: HTTP ${ma}, đã đăng.`);
  } catch (e: any) { log(`⚠ Báo nhóm Doanh nghiệp số không thành công (${e.message}), bỏ qua.`); }
}

// Dán link nhóm: kiểm, gửi tin thử, lưu. Ném Error với lời nhắn cho người dùng khi không được (không lưu gì).
export async function datNhom(khoa: string, link: string, o: { nguoi: string; tenMoiTruong: string; trang?: string }) {
  link = link.trim().slice(0, 500);
  const id = idTuLink(link);
  if (!id) throw new Error("Không thấy mã nhóm trong link. Mở nhóm trên Doanh nghiệp số, sao chép địa chỉ trên thanh trình duyệt (dạng https://dmst.dnso.vn/nhan-tin/…) rồi dán vào.");
  const k = khoaChung();
  if (!k.key || !k.thayMat) throw new Error(`Máy chủ CI/CD chưa có khoá API Doanh nghiệp số (${FILE_KHOA}). Nhờ quản trị hệ thống thêm.`);
  const ds = await goi({ ...k, nhom: "" }, "nhom");
  if (ds.ma === 401 || ds.ma === 403) throw new Error(`Doanh nghiệp số từ chối khoá API của CI/CD (HTTP ${ds.ma}: ${ds.loi}).`);
  if (ds.ma !== 200) throw new Error(`Không hỏi được Doanh nghiệp số (HTTP ${ds.ma || "lỗi mạng"}: ${ds.loi}).`);
  const nhom = (JSON.parse(ds.text).nhom ?? []).find((n: any) => n.id === id);
  if (!nhom) throw new Error(`Tài khoản gửi tin ${k.thayMat} chưa ở trong nhóm này, hoặc link không phải nhóm của DMST. Thêm tài khoản ấy vào nhóm rồi bấm lại.`);
  const d = { ...k, nhom: id };
  let ma: number;
  try {
    ma = await dangThe(d, {
      trangThai: "thong_tin",
      tieuDe: `Đã kết nối báo triển khai ${o.tenMoiTruong}`,
      noiDung: `Từ giờ mỗi lượt triển khai ${o.tenMoiTruong} xong, kết quả sẽ báo vào nhóm này.\nNgười cài đặt: ${o.nguoi}.`,
      khoaGop: `ket-noi|${khoa}|${Date.now()}`,
      ...(o.trang ? { lienKet: o.trang } : {}),
    });
  } catch (e: any) { throw new Error(`Tài khoản gửi tin có trong nhóm nhưng gửi tin thử không được (${e.message}).`); }
  const v: NhomDaDat = { nhom: id, ten: String(nhom.ten ?? ""), link, nguoi: o.nguoi, luc: new Date().toISOString() };
  ghi((all) => { all[khoa] = v; });
  return { ...v, choDuyet: ma === 202 };
}

export function boNhom(khoa: string) { ghi((all) => { delete all[khoa]; }); }

function ghi(sua: (all: Record<string, NhomDaDat>) => void) {
  mkdirSync(DIR, { recursive: true });
  const all = docJson(FILE_NHOM);
  sua(all);
  const tmp = `${FILE_NHOM}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2));
  renameSync(tmp, FILE_NHOM); // đổi tên một lần: trang cũ đang đọc không bao giờ thấy tệp ghi dở
}
