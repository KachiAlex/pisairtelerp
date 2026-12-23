"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useTenantContext } from "@/components/tenant-admin/tenant-context";
import { WORLD_CURRENCIES } from "@/lib/currencies";
import { AlertCircle, CheckCircle2, Plus, Search } from "lucide-react";

const fmt = (n: number) => `₦${Number(n || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
const inputCls = "rounded bg-theme-muted px-3 py-2 text-sm w-full";
const btnCls = "flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1.5 text-sm hover:bg-sky-500 disabled:opacity-50";

type Tab = "pegged" | "cheques" | "tax-packs" | "run-logs" | "settings";

export default function MoreFinancePage() {
  const { tenantSlug } = useTenantContext();
  const [tab, setTab] = useState<Tab>("pegged");
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const post = async (path: string, body: Record<string, unknown>) => {
    setBusy(true); setError(null); setMsg(null);
    try {
      const res = await fetch(path, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, tenantSlug }),
      });
      const j = await res.json();
      if (!j.success && j.error) throw new Error(j.error);
      setMsg("Done"); return j.data ?? j;
    } catch (e: any) { setError(e.message); return null; }
    finally { setBusy(false); }
  };

  return (
    <div className="p-6 space-y-5">
      <div>
        <h1 className="text-xl font-semibold">More Finance</h1>
        <p className="text-sm text-theme-text-secondary">Pegged currencies, cheque printing, regional tax packs, and process run logs.</p>
      </div>
      <div className="flex gap-1 border-b border-theme-border overflow-x-auto">
        {(["pegged", "cheques", "tax-packs", "run-logs", "settings"] as Tab[]).map((t) => (
          <button key={t} onClick={() => { setTab(t); setError(null); setMsg(null); }}
            className={`px-3 py-2 text-sm whitespace-nowrap ${tab === t ? "border-b-2 border-sky-500 text-sky-400" : "text-theme-text-secondary hover:text-theme-text-primary"}`}>
            {{ pegged: "Pegged Currencies", cheques: "Cheque Printing", "tax-packs": "Tax Packs", "run-logs": "Run Logs", settings: "Accounts Settings" }[t]}
          </button>
        ))}
      </div>
      {error && <div className="flex items-center gap-2 rounded bg-rose-500/10 px-4 py-3 text-rose-400"><AlertCircle className="h-4 w-4" />{error}</div>}
      {msg && <div className="flex items-center gap-2 rounded bg-emerald-500/10 px-4 py-3 text-emerald-400"><CheckCircle2 className="h-4 w-4" />{msg}</div>}

      {tab === "pegged" && <PeggedTab tenantSlug={tenantSlug} post={post} busy={busy} setError={setError} />}
      {tab === "cheques" && <ChequesTab tenantSlug={tenantSlug} post={post} busy={busy} />}
      {tab === "tax-packs" && <TaxPacksTab tenantSlug={tenantSlug} post={post} busy={busy} />}
      {tab === "run-logs" && <RunLogsTab tenantSlug={tenantSlug} />}
      {tab === "settings" && <SettingsTab tenantSlug={tenantSlug} />}
    </div>
  );
}

/** ERPNext "Accounts Settings" — the per-company posting-policy toggles. */
function SettingsTab({ tenantSlug }: { tenantSlug: string }) {
  const [s, setS] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busyS, setBusyS] = useState(false);
  const load = useCallback(async () => {
    const j = await (await fetch(`/api/finance/settings?tenantSlug=${encodeURIComponent(tenantSlug)}`)).json();
    if (j.success) setS(j.data); else setErr(j.error);
  }, [tenantSlug]);
  useEffect(() => { void load(); }, [load]);
  if (!s) return err ? <div className="text-rose-400 text-sm">{err}</div> : <div className="text-sm text-theme-text-secondary">Loading…</div>;

  const save = async (patch: Record<string, unknown>) => {
    setBusyS(true); setErr(null); setSaved(false);
    try {
      const res = await fetch("/api/finance/settings", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantSlug, ...patch }),
      });
      const j = await res.json();
      if (!j.success) throw new Error(j.error);
      setS(j.data); setSaved(true);
    } catch (e: any) { setErr(e.message); } finally { setBusyS(false); }
  };

  const Toggle = ({ field, label, hint }: { field: string; label: string; hint: string }) => (
    <label className="flex items-start gap-3 rounded border border-theme-border p-4">
      <input type="checkbox" className="mt-1" disabled={busyS}
        checked={Boolean(s[field])}
        onChange={(e) => void save({ [field]: e.target.checked })} />
      <span>
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-theme-text-secondary">{hint}</span>
      </span>
    </label>
  );

  return (
    <div className="max-w-2xl space-y-3">
      {err && <div className="text-rose-400 text-sm">{err}</div>}
      {saved && <div className="text-emerald-400 text-sm">Saved</div>}
      <Toggle field="requireBranch" label="Require branch on GL postings"
        hint="Reject any journal that resolves no branch dimension — the 'nothing posts dimension-less' rule." />
      <Toggle field="branchJournalSeries" label="Branch-stamped journal numbers"
        hint="JV-<BRANCH>-<fy>-<seq> instead of a shared JV series — matches ERPNext DC-SINV-<BRANCH> numbering." />
      <Toggle field="branchInvoiceSeries" label="Branch-stamped invoice numbers"
        hint="SINV-<BRANCH>-<fy>-<seq> when invoice numbers are server-generated." />
      <label className="flex items-start gap-3 rounded border border-theme-border p-4">
        <select className="rounded bg-theme-muted px-3 py-2 text-sm mt-1" disabled={busyS}
          value={s.creditCheckMode}
          onChange={(e) => void save({ creditCheckMode: e.target.value })}>
          <option value="block">block</option><option value="warn">warn</option><option value="off">off</option>
        </select>
        <span>
          <span className="block text-sm font-medium">Credit-limit check</span>
          <span className="block text-xs text-theme-text-secondary">How invoice issues treat customers over their credit limit.</span>
        </span>
      </label>
      <label className="flex items-start gap-3 rounded border border-theme-border p-4">
        <input type="date" className="rounded bg-theme-muted px-3 py-2 text-sm mt-1" disabled={busyS}
          value={s.accountsFrozenUntil ?? ""}
          onChange={(e) => void save({ accountsFrozenUntil: e.target.value || null })} />
        <span>
          <span className="block text-sm font-medium">Accounts frozen until</span>
          <span className="block text-xs text-theme-text-secondary">Postings dated on/before this date are rejected even in open periods.</span>
        </span>
      </label>
      <label className="flex items-start gap-3 rounded border border-theme-border p-4">
        <input type="number" className="rounded bg-theme-muted px-3 py-2 text-sm mt-1 w-28" disabled={busyS}
          defaultValue={s.defaultPaymentTermsDays}
          onBlur={(e) => void save({ defaultPaymentTermsDays: Number(e.target.value) })} />
        <span>
          <span className="block text-sm font-medium">Default payment terms (days)</span>
          <span className="block text-xs text-theme-text-secondary">Applied to new invoices without explicit terms.</span>
        </span>
      </label>
    </div>
  );
}

function PeggedTab({ tenantSlug, post, busy, setError }: any) {
  const [rows, setRows] = useState<any[]>([]);
  const [form, setForm] = useState({ currency: "", peggedTo: "", rate: "" });
  const [resolve, setResolve] = useState({ currency: "", result: null as any });
  const load = useCallback(async () => {
    const j = await (await fetch(`/api/finance/pegged?tenantSlug=${encodeURIComponent(tenantSlug)}&view=list`)).json();
    if (j.success) setRows(j.data ?? []); else setError(j.error);
  }, [tenantSlug, setError]);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="space-y-4">
      <p className="text-sm text-theme-text-secondary">Fix one currency to another — rate resolution walks the peg chain when no direct rate exists (e.g. AED → USD at 3.6725).</p>
      <div className="flex flex-wrap gap-2 items-end rounded border border-theme-border p-4">
        <select className={`${inputCls} w-44`} value={form.currency} onChange={(e) => setForm({ ...form, currency: e.target.value })}>
          <option value="">Currency…</option>
          {WORLD_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.code} — {c.name}</option>)}
        </select>
        <span className="text-theme-text-secondary pb-2">→</span>
        <select className={`${inputCls} w-44`} value={form.peggedTo} onChange={(e) => setForm({ ...form, peggedTo: e.target.value })}>
          <option value="">Pegged to…</option>
          {WORLD_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.code} — {c.name}</option>)}
        </select>
        <input className={`${inputCls} w-36`} placeholder="Rate" value={form.rate} onChange={(e) => setForm({ ...form, rate: e.target.value })} />
        <button className={btnCls} disabled={busy || form.currency.length !== 3 || form.peggedTo.length !== 3 || !form.rate}
          onClick={async () => { const r = await post("/api/finance/pegged", { ...form, rate: Number(form.rate) }); if (r) { setForm({ currency: "", peggedTo: "", rate: "" }); load(); } }}>
          <Plus className="h-3.5 w-3.5" /> Add Peg
        </button>
      </div>
      <table className="w-full text-sm">
        <thead><tr className="text-left text-theme-text-secondary border-b border-theme-border"><th className="py-2 pr-3">Currency</th><th className="py-2 pr-3">Pegged To</th><th className="py-2 pr-3 text-right">Rate</th><th className="py-2">Active</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-theme-border/60">
              <td className="py-2 pr-3 font-mono">{r.currency}</td>
              <td className="py-2 pr-3 font-mono">{r.pegged_to}</td>
              <td className="py-2 pr-3 text-right font-mono">{r.rate}</td>
              <td className="py-2">{r.active ? "Yes" : "No"}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={4} className="py-6 text-center text-theme-text-tertiary">No pegs defined</td></tr>}
        </tbody>
      </table>
      <div className="flex gap-2 items-center">
        <select className={`${inputCls} w-44`} value={resolve.currency} onChange={(e) => setResolve({ ...resolve, currency: e.target.value })}>
          <option value="">Currency…</option>
          {WORLD_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.code} — {c.name}</option>)}
        </select>
        <button className={btnCls} disabled={resolve.currency.length !== 3}
          onClick={async () => {
            const j = await (await fetch(`/api/finance/pegged?tenantSlug=${encodeURIComponent(tenantSlug)}&view=resolve&currency=${resolve.currency}`)).json();
            setResolve({ ...resolve, result: j.success ? j.data : { error: j.error } });
          }}>
          <Search className="h-3.5 w-3.5" /> Resolve Rate
        </button>
        {resolve.result && (
          <span className="text-sm font-mono">
            {resolve.result.error ? <span className="text-rose-400">{resolve.result.error}</span>
              : resolve.result ? `${resolve.result.rate} (${resolve.result.via}: ${resolve.result.path.join("→")})` : "no rate"}
          </span>
        )}
      </div>
    </div>
  );
}

const CHEQUE_FIELDS = [
  { key: "date", label: "Date", attrs: ["x", "y", "format"] },
  { key: "payee", label: "Payee", attrs: ["x", "y"] },
  { key: "amount_figures", label: "Amount (figures)", attrs: ["x", "y"] },
  { key: "amount_words", label: "Amount (words)", attrs: ["x", "y", "x2", "y2"] },
  { key: "account_no", label: "Account no (optional)", attrs: ["x", "y"] },
] as const;

function ChequesTab({ tenantSlug, post, busy }: any) {
  const [templates, setTemplates] = useState<any[]>([]);
  const [size, setSize] = useState({ w: "203", h: "93" });
  const [coords, setCoords] = useState<Record<string, Record<string, string>>>({
    date: { x: "160", y: "12", format: "DDMMYYYY" },
    payee: { x: "30", y: "32" },
    amount_figures: { x: "160", y: "45" },
    amount_words: { x: "20", y: "52", x2: "20", y2: "60" },
    account_no: {},
  });
  const [form, setForm] = useState({ name: "", bank: "" });
  const [render, setRender] = useState({ templateId: "", payee: "", amount: "", date: "", accountNo: "" });
  const [rendered, setRendered] = useState<any>(null);

  const buildFields = () => {
    const fields: Record<string, any> = {
      cheque_size: { w: Number(size.w) || 0, h: Number(size.h) || 0 },
    };
    for (const spec of CHEQUE_FIELDS) {
      const block: Record<string, any> = {};
      for (const attr of spec.attrs) {
        const raw = (coords[spec.key] ?? {})[attr];
        if (raw == null || raw === "") continue;
        block[attr] = attr === "format" ? raw : Number(raw);
      }
      if (Object.keys(block).length) fields[spec.key] = block;
    }
    return fields;
  };

  const load = useCallback(async () => {
    const j = await (await fetch(`/api/finance/cheque?tenantSlug=${encodeURIComponent(tenantSlug)}&view=templates`)).json();
    if (j.success) setTemplates(j.data ?? []);
  }, [tenantSlug]);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-3">
        <div className="font-medium text-sm">Templates <span className="text-theme-text-tertiary font-normal">(mm coordinates on cheque leaf)</span></div>
        {templates.map((t: any) => (
          <div key={t.id} className="flex justify-between text-sm border-b border-theme-border/60 py-1.5">
            <span>{t.name} {t.bank ? `(${t.bank})` : ""}</span>
            <span className="text-theme-text-secondary">{t.is_default ? "default" : ""}</span>
          </div>
        ))}
        {!templates.length && <div className="text-sm text-theme-text-tertiary">No templates yet</div>}
        <div className="grid gap-2 sm:grid-cols-2">
          <input className={inputCls} placeholder="Template name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input className={inputCls} placeholder="Bank" value={form.bank} onChange={(e) => setForm({ ...form, bank: e.target.value })} />
        </div>
        <div className="rounded border border-theme-border/60 p-3 space-y-2">
          <div className="grid grid-cols-[7rem_repeat(4,4.5rem)] items-center gap-2 text-xs font-medium uppercase tracking-wide text-theme-text-tertiary">
            <span>Cheque size</span><span>w</span><span>h</span><span /><span />
          </div>
          <div className="grid grid-cols-[7rem_repeat(4,4.5rem)] items-center gap-2">
            <span className="text-xs text-theme-text-secondary">leaf (mm)</span>
            <input className={inputCls} type="number" value={size.w} onChange={(e) => setSize({ ...size, w: e.target.value })} />
            <input className={inputCls} type="number" value={size.h} onChange={(e) => setSize({ ...size, h: e.target.value })} />
          </div>
          <div className="grid grid-cols-[7rem_repeat(4,4.5rem)] items-center gap-2 text-xs font-medium uppercase tracking-wide text-theme-text-tertiary pt-1">
            <span>Field</span><span>x</span><span>y</span><span>x2</span><span>y2</span>
          </div>
          {CHEQUE_FIELDS.map((spec) => (
            <div key={spec.key} className="grid grid-cols-[7rem_repeat(4,4.5rem)] items-center gap-2">
              <span className="text-xs text-theme-text-secondary">{spec.label}</span>
              {["x", "y", "x2", "y2"].map((attr) =>
                spec.attrs.includes(attr as never) ? (
                  <input
                    key={attr}
                    className={inputCls}
                    type="number"
                    value={(coords[spec.key] ?? {})[attr] ?? ""}
                    onChange={(e) => setCoords({ ...coords, [spec.key]: { ...coords[spec.key], [attr]: e.target.value } })}
                  />
                ) : <span key={attr} />
              )}
            </div>
          ))}
          <div className="flex items-center gap-2 pt-1">
            <span className="w-28 text-xs text-theme-text-secondary">Date format</span>
            <select
              className={inputCls}
              value={(coords.date ?? {}).format ?? "DDMMYYYY"}
              onChange={(e) => setCoords({ ...coords, date: { ...coords.date, format: e.target.value } })}
            >
              <option value="DDMMYYYY">DDMMYYYY</option>
              <option value="MMDDYYYY">MMDDYYYY</option>
              <option value="YYYY-MM-DD">YYYY-MM-DD</option>
              <option value="DD-MM-YYYY">DD-MM-YYYY</option>
            </select>
          </div>
        </div>
        <button className={btnCls} disabled={busy || !form.name}
          onClick={async () => {
            const r = await post("/api/finance/cheque", { action: "upsert-template", name: form.name, bank: form.bank || undefined, fields: buildFields(), isDefault: !templates.length });
            if (r) { setForm({ name: "", bank: "" }); load(); }
          }}>
          <Plus className="h-3.5 w-3.5" /> Save Template
        </button>
      </div>
      <div className="space-y-3">
        <div className="font-medium text-sm">Render Cheque</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <select className={inputCls} value={render.templateId} onChange={(e) => setRender({ ...render, templateId: e.target.value })}>
            <option value="">Default template</option>
            {templates.map((t: any) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <input className={inputCls} placeholder="Payee" value={render.payee} onChange={(e) => setRender({ ...render, payee: e.target.value })} />
          <input className={inputCls} placeholder="Amount" value={render.amount} onChange={(e) => setRender({ ...render, amount: e.target.value })} />
          <input className={inputCls} type="date" value={render.date} onChange={(e) => setRender({ ...render, date: e.target.value })} />
          <input className={inputCls} placeholder="Account no (opt)" value={render.accountNo} onChange={(e) => setRender({ ...render, accountNo: e.target.value })} />
        </div>
        <button className={btnCls} disabled={busy || !render.payee || !render.amount || !render.date}
          onClick={async () => {
            const r = await post("/api/finance/cheque", { action: "render", ...render, amount: Number(render.amount), templateId: render.templateId || undefined, accountNo: render.accountNo || undefined });
            if (r) setRendered(r);
          }}>
          Render
        </button>
        {rendered && (
          <div className="rounded border border-theme-border bg-theme-surface p-4 space-y-2 font-mono text-xs">
            <div className="text-right">{rendered.positions?.date?.text}</div>
            <div className="font-semibold text-base">{rendered.positions?.payee?.text}</div>
            <div className="italic">{rendered.positions?.amount_words?.text}</div>
            <div className="text-right text-base">{rendered.positions?.amount_figures?.text}</div>
            {rendered.positions?.account_no?.text && <div>A/C: {rendered.positions.account_no.text}</div>}
            <div className="text-theme-text-tertiary pt-1">positions: {JSON.stringify(rendered.positions && Object.fromEntries(Object.entries(rendered.positions).filter(([k]) => k !== "signature").map(([k, v]: any) => [k, v ? { x: v.x, y: v.y } : undefined])))}</div>
          </div>
        )}
      </div>
    </div>
  );
}

function TaxPacksTab({ tenantSlug, post, busy }: any) {
  const [packs, setPacks] = useState<any[]>([]);
  const [applied, setApplied] = useState<any[]>([]);
  const load = useCallback(async () => {
    const [p, a] = await Promise.all([
      fetch("/api/finance/tax-packs").then((r) => r.json()),
      fetch(`/api/finance/tax-packs?tenantSlug=${encodeURIComponent(tenantSlug)}&view=applied`).then((r) => r.json()),
    ]);
    if (p.success) setPacks(p.data ?? []);
    if (a.success) setApplied(a.data ?? []);
  }, [tenantSlug]);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="space-y-4">
      <p className="text-sm text-theme-text-secondary">One-click statutory setups — applies tax templates and withholding categories for a country into your Tax Engine.</p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {packs.map((p) => (
          <div key={p.code} className="rounded border border-theme-border p-4 space-y-2">
            <div className="font-medium">{p.name} <span className="text-theme-text-tertiary text-xs">{p.currency}</span></div>
            <div className="text-xs text-theme-text-secondary">{p.templates} templates · {p.withholding} WHT</div>
            <button className={btnCls} disabled={busy}
              onClick={async () => { const r = await post("/api/finance/tax-packs", { packCode: p.code }); if (r) load(); }}>
              Apply Pack
            </button>
          </div>
        ))}
      </div>
      {applied.length > 0 && (
        <div>
          <div className="font-medium text-sm mb-2">Applied</div>
          {applied.map((a: any) => (
            <div key={a.pack_code} className="text-xs text-theme-text-secondary py-1 border-b border-theme-border/60">
              {a.pack_code} — {String(a.created_at).slice(0, 16)} — {JSON.stringify(a.detail?.templates ?? [])}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RunLogsTab({ tenantSlug }: { tenantSlug: string }) {
  const [rows, setRows] = useState<any[]>([]);
  const [process, setProcess] = useState("");
  const load = useCallback(async () => {
    const p = new URLSearchParams({ tenantSlug });
    if (process) p.set("process", process);
    const j = await (await fetch(`/api/finance/process-logs?${p}`)).json();
    if (j.success) setRows(j.data ?? []);
  }, [tenantSlug, process]);
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <input className={`${inputCls} w-64`} placeholder="Filter by process (e.g. deferred-recognition)" value={process} onChange={(e) => setProcess(e.target.value)} />
      </div>
      <table className="w-full text-sm">
        <thead><tr className="text-left text-theme-text-secondary border-b border-theme-border">
          <th className="py-2 pr-3">When</th><th className="py-2 pr-3">Process</th><th className="py-2 pr-3 text-right">Items</th>
          <th className="py-2 pr-3">Status</th><th className="py-2 pr-3 text-right">Duration</th><th className="py-2">Error</th>
        </tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-theme-border/60">
              <td className="py-2 pr-3 text-xs">{String(r.created_at).slice(0, 16).replace("T", " ")}</td>
              <td className="py-2 pr-3 font-mono text-xs">{r.process}</td>
              <td className="py-2 pr-3 text-right">{r.item_count ?? "—"}</td>
              <td className={`py-2 pr-3 ${r.status === "success" ? "text-emerald-400" : r.status === "failed" ? "text-rose-400" : "text-amber-400"}`}>{r.status}</td>
              <td className="py-2 pr-3 text-right font-mono text-xs">{r.duration_ms != null ? `${r.duration_ms}ms` : "—"}</td>
              <td className="py-2 text-xs text-rose-300">{r.error ?? ""}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={6} className="py-6 text-center text-theme-text-tertiary">No process runs logged yet</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
