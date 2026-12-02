import { useMemo, useState } from "react";
import { jsPDF } from "jspdf";
import { ChevronLeft, ChevronRight, Loader2, Printer, Save, CalendarCheck, X, Store } from "lucide-react";
import api from "../../utils/api";
import { PAYMENT_MODES, GRID_TABLE, fmtAmount, todayStr, apiError } from "./pettyCashConstants";
import { voucherHeader, amountInWords } from "./PettyCashVoucher";

// Daily supplies (the Milk tab). The month is a sheet, one row per day, per
// vendor. Each day with a quantity is saved as a normal expense (so the
// payer's balance goes down that day) tagged with the item; at the end of
// the month one bill for the vendor is printed from the sheet.

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const monthNow = () => todayStr().slice(0, 7);
const shiftMonth = (ym, by) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};
const monthLabel = (ym) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
};
const daysOf = (ym) => {
  const [y, m] = ym.split("-").map(Number);
  const n = new Date(y, m, 0).getDate();
  return Array.from({ length: n }, (_, i) => `${ym}-${String(i + 1).padStart(2, "0")}`);
};
const weekday = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-GB", { weekday: "short" });
const dayDate = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "2-digit" }).replace(/ /g, "-");
const sameName = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
const blankDay = { qty: "", rate: "", personId: "" };

const cell = "h-9 w-full border border-slate-200 rounded-md px-2 text-sm outline-none bg-white text-slate-900 focus:border-slate-500 disabled:bg-slate-50 disabled:text-slate-500";

export default function DailySheet({ item = "Milk", unit = "ltr", scope, entries, people, canAdd, canEdit, canDelete, onChanged, showToast }) {
  const [projectId, setProjectId] = useState(scope.project?.id || (scope.projects.length === 1 ? scope.projects[0].id : ""));
  const [month, setMonthRaw]      = useState(monthNow());
  const [vendorPick, setVendorPick] = useState(null); // null = the latest vendor
  const [defaultsEdit, setDefaultsEdit] = useState({}); // what was changed on the "Every day" card
  const [draft, setDraft]         = useState({}); // date -> { qty, rate, personId } edited, not saved yet
  const [saving, setSaving]       = useState(false);

  const today = todayStr();
  const activePeople = useMemo(() => people.filter(p => p.isActive !== false), [people]);
  const personName = (id) => people.find(p => p.id === id)?.name || "";

  // Every saved day of this item on the picked project / office.
  const itemEntries = useMemo(
    () => entries.filter(e => e.entryType === "expense" && e.dailyItem === item && (!projectId || e.projectId === projectId)),
    [entries, item, projectId],
  );

  // Vendors used before for this item, most recent first.
  const vendorNames = useMemo(() => {
    const seen = new Map();
    itemEntries.forEach(e => { const v = e.vendorName.trim(); if (v && !seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v); });
    return [...seen.values()];
  }, [itemEntries]);

  const vendor = vendorPick ?? (vendorNames[0] || "");

  // Switching vendor, place or month drops unsaved edits.
  const setVendor = (v) => { setVendorPick(v); setDraft({}); setDefaultsEdit({}); };
  const setMonth = (fn) => { setMonthRaw(fn); setDraft({}); };
  const pickProject = (id) => { setProjectId(id); setVendorPick(null); setDraft({}); setDefaultsEdit({}); };

  // Defaults (qty, rate, paid by, mode) follow the vendor's last delivery
  // (or the last one of any vendor), unless changed on the card.
  const defaults = useMemo(() => {
    const last = itemEntries.find(e => sameName(e.vendorName, vendor)) || itemEntries[0];
    const it = last?.items?.[0];
    return {
      qty: it ? String(it.qty) : "", rate: it ? String(it.rate) : "",
      personId: last?.personId || "", paymentMode: last?.paymentMode || "cash",
      ...defaultsEdit,
    };
  }, [itemEntries, vendor, defaultsEdit]);
  const setDefaults = (fn) => setDefaultsEdit(d => ({ ...d, ...fn(defaults) }));

  // This month, per vendor — the chips on top.
  const monthVendors = useMemo(() => {
    const map = new Map();
    itemEntries.filter(e => e.entryDate.startsWith(month)).forEach(e => {
      const key = e.vendorName.trim().toLowerCase();
      const g = map.get(key) || { name: e.vendorName.trim(), qty: 0, amount: 0 };
      g.qty += Number(e.items?.[0]?.qty) || 0;
      g.amount += e.amount;
      map.set(key, g);
    });
    return [...map.values()];
  }, [itemEntries, month]);

  // Saved days of the picked vendor in the month: date -> row
  const saved = useMemo(() => {
    const map = {};
    if (!vendor.trim()) return map;
    itemEntries.filter(e => e.entryDate.startsWith(month) && sameName(e.vendorName, vendor)).forEach(e => {
      const it = e.items?.[0] || {};
      map[e.entryDate] = { qty: String(it.qty ?? ""), rate: String(it.rate ?? ""), personId: e.personId, amount: e.amount };
    });
    return map;
  }, [itemEntries, month, vendor]);

  const days = daysOf(month);
  const valueOf = (date) => draft[date] || saved[date] || blankDay;
  const isDirty = (date) => {
    const d = draft[date];
    if (!d) return false;
    const s = saved[date] || blankDay;
    return round2(d.qty) !== round2(s.qty) || (round2(d.qty) > 0 && (round2(d.rate) !== round2(s.rate) || d.personId !== s.personId));
  };
  const dirtyDays = days.filter(isDirty);

  const setDay = (date, patch) => setDraft(dr => {
    const base = dr[date] || saved[date] || blankDay;
    const next = { ...base, ...patch };
    // A day getting its first quantity picks up the default rate and payer.
    if (patch.qty !== undefined && !base.qty && patch.qty) {
      if (!next.rate) next.rate = defaults.rate;
      if (!next.personId) next.personId = defaults.personId;
    }
    return { ...dr, [date]: next };
  });

  const fillEmpty = () => {
    if (!vendor.trim()) return showToast("Pick or type the vendor first", "error");
    if (!(Number(defaults.qty) > 0) || !(Number(defaults.rate) > 0) || !defaults.personId) {
      return showToast("Fill the daily Qty, Rate and Paid By on the left first", "error");
    }
    const next = { ...draft };
    let n = 0;
    days.forEach(date => {
      if (date > today) return;
      const v = valueOf(date);
      if (Number(v.qty) > 0) return;
      next[date] = { qty: defaults.qty, rate: defaults.rate, personId: defaults.personId };
      n++;
    });
    setDraft(next);
    showToast(n ? `${n} day${n > 1 ? "s" : ""} filled — check and press Save` : "Every day up to today already has a quantity");
  };

  const save = async () => {
    if (!projectId) return showToast(`Select the ${scope.kind}`, "error");
    if (!vendor.trim()) return showToast("Vendor is required", "error");
    const list = dirtyDays.map(date => {
      const v = draft[date];
      return { date, qty: Number(v.qty) || 0, rate: Number(v.rate) || 0, personId: v.personId };
    });
    const bad = list.find(d => d.qty > 0 && (!(d.rate > 0) || !d.personId));
    if (bad) return showToast(`${dayDate(bad.date)}: rate and Paid By are needed`, "error");
    setSaving(true);
    try {
      const { data } = await api.put("/api/petty-cash/daily", {
        item, unit, vendorName: vendor.trim(), paymentMode: defaults.paymentMode,
        companyId: scope.company.id, projectId, days: list,
        createdByName: (() => { try { return JSON.parse(localStorage.getItem("bms_user") || "{}").name || ""; } catch { return ""; } })(),
      });
      const parts = [data.added && `${data.added} added`, data.updated && `${data.updated} updated`, data.removed && `${data.removed} removed`].filter(Boolean);
      showToast(parts.length ? `Saved — ${parts.join(", ")}` : "Nothing changed");
      setDraft({});
      await onChanged();
    } catch (err) { showToast(apiError(err, "Could not save"), "error"); }
    setSaving(false);
  };

  // Totals over what's on screen (saved + unsaved edits).
  const totals = days.reduce((t, date) => {
    const v = valueOf(date);
    const q = Number(v.qty) || 0;
    if (q > 0) { t.qty += q; t.amount += round2(q * (Number(v.rate) || 0)); t.days++; }
    return t;
  }, { qty: 0, amount: 0, days: 0 });

  const printBill = () => {
    if (dirtyDays.length) return showToast("Save the changes first, then print the bill", "error");
    const rows = days.map(date => ({ date, ...(saved[date] || {}) }));
    if (!rows.some(r => Number(r.qty) > 0)) return showToast("No saved deliveries for this vendor in the month", "error");
    const project = scope.projects.find(p => p.id === projectId);
    const url = URL.createObjectURL(buildMonthlyBill({
      header: voucherHeader(scope.company, project), item, unit, vendor: vendor.trim(), month,
      placeName: project?.name || "", rows,
    }));
    window.open(url, "_blank");
  };

  const readOnly = !canAdd;
  const savedLocked = (date) => !!saved[date] && !canEdit;

  return (
    <div className="relative z-0 flex flex-col gap-3 md:flex-1 md:min-h-0">
      {/* Toolbar */}
      <div className="shrink-0 flex flex-wrap items-center gap-2">
        <div className="flex items-center rounded-lg border border-slate-200 bg-white">
          <button type="button" onClick={() => setMonth(m => shiftMonth(m, -1))} className="h-9 w-9 inline-flex items-center justify-center text-slate-500 hover:text-slate-900"><ChevronLeft size={16} /></button>
          <input type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)}
            className="h-9 px-1 text-sm font-semibold text-slate-800 outline-none bg-transparent" />
          <button type="button" onClick={() => setMonth(m => shiftMonth(m, 1))} className="h-9 w-9 inline-flex items-center justify-center text-slate-500 hover:text-slate-900"><ChevronRight size={16} /></button>
        </div>
        {!scope.project && (
          <select value={projectId} onChange={e => pickProject(e.target.value)}
            className="h-9 border border-slate-200 bg-white rounded-lg px-3 text-sm outline-none focus:border-slate-400">
            <option value="">Select {scope.kind}</option>
            {scope.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <div className="relative">
          <Store size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input value={vendor} onChange={e => setVendor(e.target.value)} list="daily-vendors" placeholder={`${item} vendor`}
            className="h-9 w-56 pl-9 pr-3 border border-slate-200 bg-white rounded-lg text-sm outline-none focus:border-slate-400" />
          <datalist id="daily-vendors">{vendorNames.map(v => <option key={v} value={v} />)}</datalist>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <button type="button" onClick={printBill}
            className="h-9 px-3 flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white text-sm font-medium text-slate-700 hover:bg-slate-50">
            <Printer size={15} /> Monthly Bill
          </button>
          {!readOnly && (
            <button type="button" onClick={save} disabled={saving || !dirtyDays.length}
              className="h-9 px-3.5 flex items-center gap-1.5 rounded-lg bg-slate-900 text-white text-sm font-semibold hover:bg-slate-700 disabled:opacity-50">
              {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} Save{dirtyDays.length ? ` (${dirtyDays.length})` : ""}
            </button>
          )}
        </div>
      </div>

      {/* This month's vendors */}
      {monthVendors.length > 0 && (
        <div className="shrink-0 flex flex-wrap gap-2">
          {monthVendors.map(v => (
            <button key={v.name} type="button" onClick={() => setVendor(v.name)}
              className={`px-3 py-1.5 rounded-lg border text-left text-xs ${sameName(v.name, vendor) ? "border-slate-900 bg-slate-900 text-white" : "border-slate-200 bg-white text-slate-700 hover:border-slate-400"}`}>
              <span className="font-semibold">{v.name}</span>
              <span className="opacity-70"> · {round2(v.qty)} {unit} · ₹ {fmtAmount(v.amount)}</span>
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-col md:flex-row gap-3 md:flex-1 md:min-h-0">
        {/* Daily defaults */}
        {!readOnly && (
          <div className="md:w-60 shrink-0 bg-white rounded-xl border border-slate-200 p-3 space-y-3 self-start">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Every day</p>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-slate-600">Qty ({unit})
                <input type="number" min="0" step="0.25" value={defaults.qty} onChange={e => setDefaults(d => ({ ...d, qty: e.target.value }))} className={`${cell} mt-1`} />
              </label>
              <label className="text-xs text-slate-600">Rate (₹/{unit})
                <input type="number" min="0" step="0.01" value={defaults.rate} onChange={e => setDefaults(d => ({ ...d, rate: e.target.value }))} className={`${cell} mt-1`} />
              </label>
            </div>
            <label className="block text-xs text-slate-600">Paid By
              <select value={defaults.personId} onChange={e => setDefaults(d => ({ ...d, personId: e.target.value }))} className={`${cell} mt-1`}>
                <option value="">Select person</option>
                {activePeople.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label className="block text-xs text-slate-600">Payment mode
              <select value={defaults.paymentMode} onChange={e => setDefaults(d => ({ ...d, paymentMode: e.target.value }))} className={`${cell} mt-1`}>
                {PAYMENT_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            <button type="button" onClick={fillEmpty}
              className="w-full h-9 flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 text-sm font-medium text-slate-700 hover:bg-slate-50">
              <CalendarCheck size={15} /> Fill empty days
            </button>
            <p className="text-[11px] leading-snug text-slate-500">
              Fills every day up to today that has no quantity. Change any day in the sheet (0 or blank = no delivery), then Save.
              Each saved day is an expense of the person who paid, so their balance goes down.
            </p>
          </div>
        )}

        {/* Month sheet */}
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden md:flex-1 md:min-h-0 md:flex md:flex-col">
          <div className="overflow-auto md:flex-1 md:min-h-0">
            <table className={GRID_TABLE}>
              <thead className="text-slate-600 bg-slate-50 sticky top-0 z-10">
                <tr className="[&>th]:px-3 [&>th]:py-2.5 [&>th]:font-semibold [&>th]:text-left [&>th]:border-b [&>th]:border-slate-200">
                  <th className="w-36">Date</th>
                  <th className="w-28">Qty ({unit})</th>
                  <th className="w-28">Rate (₹)</th>
                  <th className="w-32 !text-right">Amount</th>
                  <th>Paid By</th>
                  <th className="w-12" />
                </tr>
              </thead>
              <tbody>
                {days.map(date => {
                  const v = valueOf(date);
                  const future = date > today;
                  const locked = readOnly || future || savedLocked(date);
                  const amount = round2((Number(v.qty) || 0) * (Number(v.rate) || 0));
                  const dirty = isDirty(date);
                  return (
                    <tr key={date} className={`border-b border-slate-100 [&>td]:px-3 [&>td]:py-1.5 ${dirty ? "bg-amber-50" : future ? "bg-slate-50/60" : ""}`}>
                      <td className={`whitespace-nowrap ${future ? "text-slate-400" : "text-slate-800"}`}>
                        {dayDate(date)} <span className="text-xs text-slate-400">{weekday(date)}</span>
                      </td>
                      <td><input type="number" min="0" step="0.25" value={v.qty} disabled={locked} onChange={e => setDay(date, { qty: e.target.value })} className={cell} /></td>
                      <td><input type="number" min="0" step="0.01" value={v.qty ? v.rate : ""} disabled={locked || !v.qty} onChange={e => setDay(date, { rate: e.target.value })} className={cell} /></td>
                      <td className="text-right tabular-nums font-medium text-slate-800">{amount > 0 ? fmtAmount(amount) : <span className="text-slate-300">—</span>}</td>
                      <td>
                        {v.qty ? (
                          <select value={v.personId} disabled={locked} onChange={e => setDay(date, { personId: e.target.value })} className={cell}>
                            <option value="">Select person</option>
                            {activePeople.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                            {v.personId && !activePeople.some(p => p.id === v.personId) && <option value={v.personId}>{personName(v.personId)}</option>}
                          </select>
                        ) : <span className="text-slate-300">—</span>}
                      </td>
                      <td className="text-center">
                        {!locked && v.qty && (!saved[date] || canDelete || draft[date]) && (
                          <button type="button" title="No delivery this day" onClick={() => setDay(date, { qty: "" })}
                            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-rose-600 hover:bg-rose-50"><X size={14} /></button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="sticky bottom-0 bg-slate-50 font-semibold text-slate-900">
                <tr className="[&>td]:px-3 [&>td]:py-2.5 border-t border-slate-200">
                  <td>{totals.days} day{totals.days === 1 ? "" : "s"}</td>
                  <td className="tabular-nums">{round2(totals.qty)} {unit}</td>
                  <td />
                  <td className="text-right tabular-nums">₹ {fmtAmount(totals.amount)}</td>
                  <td colSpan={2} className="text-xs font-normal text-slate-500">{dirtyDays.length ? `${dirtyDays.length} unsaved change${dirtyDays.length > 1 ? "s" : ""}` : ""}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Monthly bill (A4 portrait) ───────────────────────────────────────────
function buildMonthlyBill({ header, item, unit, vendor, month, placeName, rows }) {
  const doc = new jsPDF({ unit: "mm", format: "a4" }); // 210 × 297
  const L = 15, R = 195, W = R - L;
  let y = 16;

  doc.setFont("helvetica", "bold"); doc.setFontSize(14);
  doc.text(header.name, 105, y, { align: "center" }); y += 5;
  if (header.address) {
    doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
    doc.splitTextToSize(header.address, W).forEach(line => { doc.text(line, 105, y, { align: "center" }); y += 4; });
  }
  y += 2;
  doc.setDrawColor(60); doc.setLineWidth(0.4); doc.line(L, y, R, y); y += 7;
  doc.setFont("helvetica", "bold"); doc.setFontSize(12);
  doc.text(`${item.toUpperCase()} BILL - ${monthLabel(month).toUpperCase()}`, 105, y, { align: "center" }); y += 8;

  const first = rows[0].date, last = rows[rows.length - 1].date;
  doc.setFontSize(9.5);
  const kv = (label, value, x, yy) => {
    doc.setFont("helvetica", "bold"); doc.text(label, x, yy);
    doc.setFont("helvetica", "normal"); doc.text(String(value || "-"), x + doc.getTextWidth(label) + 2, yy);
  };
  kv("Vendor:", vendor, L, y); kv("Period:", `${dayDate(first)} to ${dayDate(last)}`, 120, y); y += 5.5;
  kv("Site / Office:", placeName, L, y); kv("Bill Date:", dayDate(todayStr()), 120, y); y += 6;

  // Table
  const cols = [
    { label: "S.No", w: 14, align: "center" },
    { label: "Date", w: 30, align: "left" },
    { label: "Day", w: 20, align: "left" },
    { label: `Qty (${unit})`, w: 36, align: "right" },
    { label: "Rate (Rs.)", w: 36, align: "right" },
    { label: "Amount (Rs.)", w: W - 136, align: "right" },
  ];
  const rowH = 5.6;
  const drawRow = (vals, opts = {}) => {
    let x = L;
    if (opts.fill) { doc.setFillColor(240, 240, 240); doc.rect(L, y, W, rowH, "F"); }
    doc.setFont("helvetica", opts.bold ? "bold" : "normal");
    cols.forEach((c, i) => {
      doc.rect(x, y, c.w, rowH);
      const tx = c.align === "right" ? x + c.w - 2 : c.align === "center" ? x + c.w / 2 : x + 2;
      if (vals[i] !== undefined && vals[i] !== "") doc.text(String(vals[i]), tx, y + 3.9, { align: c.align });
      x += c.w;
    });
    y += rowH;
  };
  doc.setLineWidth(0.2); doc.setDrawColor(120); doc.setFontSize(8.5);
  drawRow(cols.map(c => c.label), { bold: true, fill: true });
  let tQty = 0, tAmt = 0;
  rows.forEach((r, i) => {
    const q = Number(r.qty) || 0;
    const amt = q > 0 ? round2(r.amount ?? q * Number(r.rate)) : 0;
    tQty += q; tAmt += amt;
    drawRow([i + 1, dayDate(r.date), weekday(r.date), q > 0 ? round2(q) : "-", q > 0 ? fmtAmount(r.rate) : "-", q > 0 ? fmtAmount(amt) : "-"]);
  });
  tAmt = round2(tAmt);
  drawRow(["", "Total", "", round2(tQty), "", fmtAmount(tAmt)], { bold: true, fill: true });

  y += 6;
  doc.setFontSize(9.5);
  kv("Amount in Words:", `Rupees ${amountInWords(tAmt)} Only`, L, y);
  y = Math.max(y + 24, 272);
  doc.setFont("helvetica", "normal");
  [["Vendor's Signature", L], ["Prepared by", 90], ["Approved by", R - 35]].forEach(([label, x]) => {
    doc.line(x, y - 4, x + 35, y - 4);
    doc.text(label, x, y);
  });
  return doc.output("blob");
}
