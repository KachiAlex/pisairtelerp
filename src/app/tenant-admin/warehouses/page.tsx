"use client";

import React, { useEffect, useState } from "react";
import {
  AlertCircle, Boxes, Loader2, MonitorSmartphone, Plus, Trash2, Truck, Warehouse as WarehouseIcon, X,
} from "lucide-react";
import { useTenantContext } from "@/components/tenant-admin/tenant-context";

const fmt = (n: number) =>
  `₦${Number(n || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;

type Warehouse = {
  id: string; name: string; code: string; type: string; is_group: boolean;
  parent_warehouse_id: string | null; branch_id: string | null; status: string;
};
type Balance = {
  productSku: string; warehouseId: string; warehouseCode: string;
  warehouseName: string; branchId: string | null; quantity: number; value: number;
};
type Voucher = {
  id: string; referenceId: string; chargeType: string; totalAmount: number;
  allocationMethod: string; allocations: { sku: string; amount: number }[];
  status: string; createdAt: string;
};
type Register = {
  id: string; code: string; name: string; isActive: boolean;
  warehouseId: string | null; branchId: string | null; allowedTenders: string[] | null;
};
type Branch = { id: string; name: string; code?: string | null };
type Transfer = {
  id: string; product_id: string; product_sku: string | null; quantity: number;
  from_warehouse_id: string | null; to_warehouse_id: string | null;
  from_location: string | null; to_location: string | null;
  status: string; received_quantity: number; shortage_quantity: number;
  in_transit_warehouse_id: string | null; created_at: string;
};
type TenantUser = { id: string; name: string; email: string };
type BranchAssignment = { user_id: string; branch_id: string };

const TENDER_METHODS = ["cash", "pos", "bank_transfer", "mobile_money", "store_credit"] as const;

const emptyLcItem = () => ({ sku: "", quantity: "1", unitCost: "", allocatedAmount: "" });

export default function WarehousesPage() {
  const { tenantSlug } = useTenantContext();
  const [tab, setTab] = useState<"warehouses" | "stock" | "transfers" | "landed" | "registers" | "access">("warehouses");
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [vouchers, setVouchers] = useState<Voucher[]>([]);
  const [registers, setRegisters] = useState<Register[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [users, setUsers] = useState<TenantUser[]>([]);
  const [assignments, setAssignments] = useState<BranchAssignment[]>([]);
  const [accessUserId, setAccessUserId] = useState("");
  const [stockFilter, setStockFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const [showWh, setShowWh] = useState(false);
  const [showLc, setShowLc] = useState(false);
  const [showReg, setShowReg] = useState(false);
  const [whForm, setWhForm] = useState({
    name: "", code: "", parentWarehouseId: "", branchId: "", type: "warehouse", isGroup: false,
  });
  const [lcForm, setLcForm] = useState({
    referenceId: "", chargeType: "freight", totalAmount: "", allocationMethod: "value",
  });
  const [lcItems, setLcItems] = useState([emptyLcItem()]);
  const [regForm, setRegForm] = useState({ code: "", name: "", warehouseId: "", branchId: "", tenders: [] as string[] });
  const [editReg, setEditReg] = useState<Register | null>(null);
  const [trForm, setTrForm] = useState({ productId: "", quantity: "", fromWarehouseId: "", toWarehouseId: "" });
  const [receiveForm, setReceiveForm] = useState<Record<string, { qty: string; action: "variance" | "return" }>>({});

  const qs = () => `tenantSlug=${encodeURIComponent(tenantSlug)}`;

  const load = async () => {
    if (!tenantSlug) return;
    setLoading(true); setError(null);
    try {
      const stockParams = stockFilter ? `&warehouseId=${stockFilter}` : "";
      const [w, b, v, r, br, t, u, a] = await Promise.all([
        fetch(`/api/inventory/warehouses?${qs()}`).then((x) => x.json()),
        fetch(`/api/inventory/warehouses/stock?${qs()}${stockParams}`).then((x) => x.json()),
        fetch(`/api/inventory/landed-cost?${qs()}`).then((x) => x.json()),
        fetch(`/api/pos/registers?${qs()}&all=1`).then((x) => x.json()),
        fetch(`/api/finance/branches?${qs()}`).then((x) => x.json()).catch(() => ({})),
        fetch(`/api/inventory/stock-transfers?${qs()}`).then((x) => x.json()).catch(() => ({})),
        fetch(`/api/tenant/users?${qs()}`).then((x) => x.json()).catch(() => ({})),
        fetch(`/api/finance/branches/access?${qs()}`).then((x) => x.json()).catch(() => ({})),
      ]);
      setWarehouses(w.warehouses ?? []);
      setBalances(b.balances ?? []);
      setVouchers(v.vouchers ?? []);
      setRegisters(r.registers ?? []);
      setBranches(br.branches ?? []);
      setTransfers(t.transfers ?? []);
      setUsers((u.users ?? []).map((x: any) => ({ id: x.id, name: x.name, email: x.email })));
      setAssignments(
        (a.assignments ?? []).map((x: any) => ({ user_id: x.userId, branch_id: x.branchId }))
      );
      if (w.error) setError(w.error);
    } catch (e: any) { setError(e.message); } finally { setLoading(false); }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantSlug, stockFilter]);

  const post = async (url: string, body: any, success: string, onDone?: () => void, method = "POST") => {
    setBusy(true); setError(null); setMsg(null);
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Request failed");
      setMsg(success); onDone?.();
      await load();
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };

  const TABS = [
    ["warehouses", "Warehouses", WarehouseIcon], ["stock", "Stock by warehouse", Boxes],
    ["transfers", "Stock transfers", Truck], ["landed", "Landed cost", Truck],
    ["registers", "POS registers", MonitorSmartphone], ["access", "Branch access", AlertCircle],
  ] as const;

  return (
    <div className="p-6 space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <WarehouseIcon className="h-6 w-6 text-sky-400" />
          <div>
            <h1 className="text-xl font-semibold">Warehouses &amp; Stock Locations</h1>
            <p className="text-sm text-theme-text-secondary">Stock locations, per-warehouse balances, landed cost vouchers, and till registers</p>
          </div>
        </div>
        <div className="flex gap-2">
          {tab === "warehouses" && (
            <button onClick={() => setShowWh(true)}
              className="flex items-center gap-1.5 rounded bg-emerald-600 px-3 py-1.5 text-sm hover:bg-emerald-500">
              <Plus className="h-4 w-4" /> New warehouse
            </button>
          )}
          {tab === "landed" && (
            <button onClick={() => setShowLc(true)}
              className="flex items-center gap-1.5 rounded bg-emerald-600 px-3 py-1.5 text-sm hover:bg-emerald-500">
              <Plus className="h-4 w-4" /> New voucher
            </button>
          )}
          {tab === "registers" && (
            <button onClick={() => { setEditReg(null); setRegForm({ code: "", name: "", warehouseId: "", branchId: "", tenders: [] }); setShowReg(true); }}
              className="flex items-center gap-1.5 rounded bg-emerald-600 px-3 py-1.5 text-sm hover:bg-emerald-500">
              <Plus className="h-4 w-4" /> New register
            </button>
          )}
        </div>
      </div>

      {error && <div className="flex items-center gap-2 rounded bg-rose-500/10 px-4 py-3 text-rose-400"><AlertCircle className="h-4 w-4" />{error}</div>}
      {msg && <div className="rounded bg-emerald-500/10 px-4 py-3 text-emerald-400">{msg}</div>}

      <div className="flex gap-1 border-b border-theme-border">
        {TABS.map(([key, label, Icon]) => (
          <button key={key} onClick={() => setTab(key)}
            className={`flex items-center gap-1.5 px-4 py-2 text-sm border-b-2 -mb-px ${
              tab === key ? "border-sky-400 text-sky-400" : "border-transparent text-theme-text-secondary hover:text-theme-text-primary"}`}>
            <Icon className="h-3.5 w-3.5" /> {label}
          </button>
        ))}
      </div>
      {loading && <Loader2 className="h-5 w-5 animate-spin text-theme-text-secondary" />}

      {tab === "warehouses" && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-theme-text-secondary">
              {["Code", "Name", "Type", "Parent", "Branch", "Status", ""].map((h) => (
                <th key={h} className="px-3 py-2">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {warehouses.map((w) => (
              <tr key={w.id} className="border-t border-theme-border">
                <td className="px-3 py-2 font-mono text-xs">{w.code}</td>
                <td className="px-3 py-2">{w.name}{w.is_group && <span className="ml-2 text-xs text-theme-text-tertiary">(group)</span>}</td>
                <td className="px-3 py-2 capitalize text-theme-text-secondary">{w.type}</td>
                <td className="px-3 py-2 text-theme-text-secondary">
                  {warehouses.find((p) => p.id === w.parent_warehouse_id)?.name ?? "—"}
                </td>
                <td className="px-3 py-2 text-theme-text-secondary">
                  {branches.find((b) => b.id === w.branch_id)?.name ?? w.branch_id ?? "—"}
                </td>
                <td className="px-3 py-2">
                  <span className={`rounded px-2 py-0.5 text-xs ${w.status === "active" ? "bg-emerald-500/15 text-emerald-400" : "bg-theme-muted/15 text-theme-text-secondary"}`}>
                    {w.status}
                  </span>
                </td>
                <td className="px-3 py-2">
                  {!w.is_group && (
                    <button disabled={busy}
                      onClick={() => void post(`/api/inventory/warehouses/${w.id}?${qs()}`, {}, "Warehouse deleted", undefined, "DELETE")}
                      className="flex items-center gap-1 text-xs text-rose-400 hover:underline">
                      <Trash2 className="h-3 w-3" /> Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {warehouses.length === 0 && !loading && (
              <tr><td colSpan={7} className="px-3 py-6 text-center text-theme-text-tertiary">No warehouses — create your first stock location.</td></tr>
            )}
          </tbody>
        </table>
      )}

      {tab === "stock" && (
        <div className="space-y-3">
          <select className="rounded bg-theme-muted px-3 py-1.5 text-sm"
            value={stockFilter} onChange={(e) => setStockFilter(e.target.value)}>
            <option value="">All warehouses</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-theme-text-secondary">
                {["SKU", "Warehouse", "Qty", "Value"].map((h) => (
                  <th key={h} className="px-3 py-2">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {balances.map((b, i) => (
                <tr key={i} className="border-t border-theme-border">
                  <td className="px-3 py-2 font-mono text-xs">{b.productSku}</td>
                  <td className="px-3 py-2">{b.warehouseName} <span className="text-xs text-theme-text-tertiary">({b.warehouseCode})</span></td>
                  <td className={`px-3 py-2 ${b.quantity < 0 ? "text-rose-400" : ""}`}>{b.quantity}</td>
                  <td className="px-3 py-2">{fmt(b.value)}</td>
                </tr>
              ))}
              {balances.length === 0 && !loading && (
                <tr><td colSpan={4} className="px-3 py-6 text-center text-theme-text-tertiary">No stock balances</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === "transfers" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-2 rounded border border-theme-border p-4">
            <input className="rounded bg-theme-muted px-3 py-2 text-sm w-48" placeholder="Product id / SKU"
              value={trForm.productId} onChange={(e) => setTrForm({ ...trForm, productId: e.target.value })} />
            <input type="number" className="rounded bg-theme-muted px-3 py-2 text-sm w-28" placeholder="Qty"
              value={trForm.quantity} onChange={(e) => setTrForm({ ...trForm, quantity: e.target.value })} />
            <select className="rounded bg-theme-muted px-3 py-2 text-sm" value={trForm.fromWarehouseId}
              onChange={(e) => setTrForm({ ...trForm, fromWarehouseId: e.target.value })}>
              <option value="">From warehouse…</option>
              {warehouses.filter((w) => !w.is_group && w.type !== "transit").map((w) => (
                <option key={w.id} value={w.id}>{w.name}</option>
              ))}
            </select>
            <span className="text-theme-text-secondary pb-2">→</span>
            <select className="rounded bg-theme-muted px-3 py-2 text-sm" value={trForm.toWarehouseId}
              onChange={(e) => setTrForm({ ...trForm, toWarehouseId: e.target.value })}>
              <option value="">To warehouse…</option>
              {warehouses.filter((w) => !w.is_group && w.type !== "transit").map((w) => (
                <option key={w.id} value={w.id}>{w.name}</option>
              ))}
            </select>
            <button disabled={busy || !trForm.productId || !Number(trForm.quantity) || !trForm.fromWarehouseId || !trForm.toWarehouseId}
              onClick={() => void post(`/api/inventory/stock-transfers?${qs()}`, {
                productId: trForm.productId, quantity: Number(trForm.quantity),
                fromWarehouseId: trForm.fromWarehouseId, toWarehouseId: trForm.toWarehouseId,
              }, "Transfer created — dispatch it to move the goods", () => setTrForm({ productId: "", quantity: "", fromWarehouseId: "", toWarehouseId: "" }))}
              className="rounded bg-emerald-600 px-3 py-2 text-sm hover:bg-emerald-500 disabled:opacity-50">
              New transfer
            </button>
          </div>

          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-theme-text-secondary">
                {["Product", "Qty", "Lane", "Status", "In transit", ""].map((h) => (
                  <th key={h} className="px-3 py-2">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {transfers.map((t) => {
                const whName = (id: string | null) => warehouses.find((w) => w.id === id)?.name ?? id ?? "—";
                const outstanding = Number(t.quantity) - Number(t.received_quantity ?? 0);
                const rf = receiveForm[t.id] ?? { qty: String(outstanding), action: "variance" as const };
                const setRf = (patch: Partial<typeof rf>) =>
                  setReceiveForm({ ...receiveForm, [t.id]: { ...rf, ...patch } });
                return (
                  <tr key={t.id} className="border-t border-theme-border align-top">
                    <td className="px-3 py-2 font-mono text-xs">{t.product_sku ?? t.product_id}</td>
                    <td className="px-3 py-2">{t.quantity}
                      {Number(t.shortage_quantity ?? 0) > 0 && (
                        <span className="ml-1 text-xs text-rose-400">(−{t.shortage_quantity} short)</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-theme-text-secondary">
                      {whName(t.from_warehouse_id) ?? t.from_location} → {whName(t.to_warehouse_id) ?? t.to_location}
                    </td>
                    <td className="px-3 py-2">
                      <span className={`rounded px-2 py-0.5 text-xs ${
                        t.status === "completed" ? "bg-emerald-500/15 text-emerald-400"
                        : t.status === "cancelled" ? "bg-theme-muted/15 text-theme-text-secondary"
                        : "bg-amber-500/15 text-amber-400"}`}>
                        {t.status.replace(/_/g, " ")}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-xs text-theme-text-secondary">
                      {t.in_transit_warehouse_id ? whName(t.in_transit_warehouse_id) : "—"}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {t.status === "pending" && (
                          <button disabled={busy}
                            onClick={() => void post(`/api/inventory/stock-transfers?${qs()}&id=${t.id}&action=dispatch`, {}, "Dispatched — goods in transit", undefined, "PATCH")}
                            className="rounded bg-sky-700 px-2 py-1 text-xs hover:bg-sky-600">Dispatch</button>
                        )}
                        {["dispatched", "partially_received"].includes(t.status) && (
                          <>
                            <input type="number" className="w-20 rounded bg-theme-muted px-2 py-1 text-xs"
                              value={rf.qty} onChange={(e) => setRf({ qty: e.target.value })} />
                            <select className="rounded bg-theme-muted px-1.5 py-1 text-xs" value={rf.action}
                              onChange={(e) => setRf({ action: e.target.value as "variance" | "return" })}>
                              <option value="variance">short → variance</option>
                              <option value="return">short → return</option>
                            </select>
                            <button disabled={busy}
                              onClick={() => void post(`/api/inventory/stock-transfers?${qs()}&id=${t.id}&action=receive`, {
                                receivedQuantity: Number(rf.qty) || outstanding, final: true, shortageAction: rf.action,
                              }, "Received", undefined, "PATCH")}
                              className="rounded bg-emerald-700 px-2 py-1 text-xs hover:bg-emerald-600">Receive</button>
                          </>
                        )}
                        {t.status !== "completed" && t.status !== "cancelled" && (
                          <button disabled={busy}
                            onClick={() => void post(`/api/inventory/stock-transfers?${qs()}&id=${t.id}&action=cancel`, {}, "Transfer cancelled", undefined, "PATCH")}
                            className="text-xs text-rose-400 hover:underline">Cancel</button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {transfers.length === 0 && !loading && (
                <tr><td colSpan={6} className="px-3 py-6 text-center text-theme-text-tertiary">
                  No transfers — create one to move stock between warehouses via the transit lane.
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === "access" && (
        <div className="space-y-4 max-w-3xl">
          <p className="text-sm text-theme-text-secondary">
            Restrict a user to specific branches (ERPNext User Permission on Cost Center).
            A user with assignments can only create documents and post journals for those
            branches; no assignments = unrestricted.
          </p>
          <div className="flex items-end gap-2 rounded border border-theme-border p-4">
            <label className="text-xs text-theme-text-secondary">User
              <select className="w-72 rounded bg-theme-muted px-3 py-2 text-sm block mt-1"
                value={accessUserId} onChange={(e) => setAccessUserId(e.target.value)}>
                <option value="">Select user…</option>
                {users.map((u) => <option key={u.id} value={u.id}>{u.name ?? u.email} ({u.email})</option>)}
              </select>
            </label>
          </div>
          {accessUserId && (
            <div className="rounded border border-theme-border p-4 space-y-2">
              <div className="text-xs text-theme-text-secondary">Allowed branches (none checked = unrestricted)</div>
              {branches.map((b) => {
                const checked = assignments.some((a) => a.user_id === accessUserId && a.branch_id === b.id);
                return (
                  <label key={b.id} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={checked}
                      onChange={(e) => {
                        setAssignments(e.target.checked
                          ? [...assignments, { user_id: accessUserId, branch_id: b.id }]
                          : assignments.filter((a) => !(a.user_id === accessUserId && a.branch_id === b.id)));
                      }} />
                    {b.name} {b.code ? <span className="text-xs text-theme-text-tertiary">({b.code})</span> : null}
                  </label>
                );
              })}
              <button disabled={busy}
                onClick={() => void post(`/api/finance/branches/access?${qs()}`, {
                  userId: accessUserId,
                  branchIds: assignments.filter((a) => a.user_id === accessUserId).map((a) => a.branch_id),
                }, "Branch access saved")}
                className="mt-2 rounded bg-emerald-600 px-3 py-1.5 text-sm hover:bg-emerald-500 disabled:opacity-50">
                Save access
              </button>
            </div>
          )}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-theme-text-secondary">
                <th className="px-3 py-2">User</th><th className="px-3 py-2">Restricted to</th>
              </tr>
            </thead>
            <tbody>
              {[...new Set(assignments.map((a) => a.user_id))].map((uid) => {
                const u = users.find((x) => x.id === uid);
                return (
                  <tr key={uid} className="border-t border-theme-border">
                    <td className="px-3 py-2">{u?.name ?? u?.email ?? uid}</td>
                    <td className="px-3 py-2 text-theme-text-secondary">
                      {assignments.filter((a) => a.user_id === uid)
                        .map((a) => branches.find((b) => b.id === a.branch_id)?.name ?? a.branch_id)
                        .join(", ")}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {tab === "landed" && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-theme-text-secondary">
              {["Reference", "Charge", "Amount", "Allocation", "Items", "Status", "Posted"].map((h) => (
                <th key={h} className="px-3 py-2">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {vouchers.map((v) => (
              <tr key={v.id} className="border-t border-theme-border">
                <td className="px-3 py-2 font-mono text-xs">{v.referenceId}</td>
                <td className="px-3 py-2 capitalize">{v.chargeType.replace(/_/g, " ")}</td>
                <td className="px-3 py-2">{fmt(v.totalAmount)}</td>
                <td className="px-3 py-2 text-theme-text-secondary">{v.allocationMethod}</td>
                <td className="px-3 py-2 text-theme-text-secondary">{v.allocations?.length ?? 0} sku(s)</td>
                <td className="px-3 py-2">
                  <span className={`rounded px-2 py-0.5 text-xs ${v.status === "posted" ? "bg-emerald-500/15 text-emerald-400" : "bg-theme-muted/15 text-theme-text-secondary"}`}>
                    {v.status}
                  </span>
                </td>
                <td className="px-3 py-2 text-theme-text-secondary">{String(v.createdAt).slice(0, 10)}</td>
              </tr>
            ))}
            {vouchers.length === 0 && !loading && (
              <tr><td colSpan={7} className="px-3 py-6 text-center text-theme-text-tertiary">
                No landed-cost vouchers — allocate freight/customs onto received stock.
              </td></tr>
            )}
          </tbody>
        </table>
      )}

      {tab === "registers" && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-theme-text-secondary">
              {["Code", "Name", "Warehouse", "Branch", "Tenders", "Status", ""].map((h) => (
                <th key={h} className="px-3 py-2">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {registers.map((r) => (
              <tr key={r.id} className="border-t border-theme-border">
                <td className="px-3 py-2 font-mono">{r.code}</td>
                <td className="px-3 py-2">{r.name}</td>
                <td className="px-3 py-2 text-theme-text-secondary">
                  {warehouses.find((w) => w.id === r.warehouseId)?.name ?? "—"}
                </td>
                <td className="px-3 py-2 text-theme-text-secondary">
                  {branches.find((b) => b.id === r.branchId)?.name ?? "—"}
                </td>
                <td className="px-3 py-2 text-xs text-theme-text-secondary">
                  {r.allowedTenders?.length ? r.allowedTenders.join(", ") : "all"}
                </td>
                <td className="px-3 py-2">
                  <span className={`rounded px-2 py-0.5 text-xs ${r.isActive ? "bg-emerald-500/15 text-emerald-400" : "bg-theme-muted/15 text-theme-text-secondary"}`}>
                    {r.isActive ? "active" : "inactive"}
                  </span>
                </td>
                <td className="px-3 py-2">
                  <div className="flex gap-2">
                    <button disabled={busy}
                      onClick={() => {
                        setEditReg(r);
                        setRegForm({ code: r.code, name: r.name, warehouseId: r.warehouseId ?? "", branchId: r.branchId ?? "", tenders: r.allowedTenders ?? [] });
                        setShowReg(true);
                      }}
                      className="text-xs text-theme-text-secondary hover:underline">Edit</button>
                    <button disabled={busy}
                      onClick={() => void post(`/api/pos/registers?${qs()}`, { id: r.id, isActive: !r.isActive }, `Register ${r.isActive ? "deactivated" : "activated"}`, undefined, "PATCH")}
                      className="text-xs text-sky-400 hover:underline">
                      {r.isActive ? "Deactivate" : "Activate"}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {registers.length === 0 && !loading && (
              <tr><td colSpan={5} className="px-3 py-6 text-center text-theme-text-tertiary">
                No registers — create one per till to scope shifts and receipt sequences.
              </td></tr>
            )}
          </tbody>
        </table>
      )}

      {showWh && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-theme-overlay">
          <div className="w-full max-w-md rounded-lg border border-theme-border bg-theme-surface p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">New warehouse</h2>
              <button onClick={() => setShowWh(false)}><X className="h-4 w-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input className="rounded bg-theme-muted px-3 py-2 text-sm" placeholder="Name"
                value={whForm.name} onChange={(e) => setWhForm({ ...whForm, name: e.target.value })} />
              <input className="rounded bg-theme-muted px-3 py-2 text-sm uppercase" placeholder="Code"
                value={whForm.code} onChange={(e) => setWhForm({ ...whForm, code: e.target.value.toUpperCase() })} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-theme-text-secondary">Type
                <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                  value={whForm.type} onChange={(e) => setWhForm({ ...whForm, type: e.target.value })}>
                  <option value="warehouse">Warehouse</option><option value="transit">Transit</option>
                </select>
              </label>
              <label className="text-xs text-theme-text-secondary">Branch
                <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                  value={whForm.branchId} onChange={(e) => setWhForm({ ...whForm, branchId: e.target.value })}>
                  <option value="">None</option>
                  {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
            </div>
            <label className="block text-xs text-theme-text-secondary">Parent warehouse (optional)
              <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                value={whForm.parentWarehouseId} onChange={(e) => setWhForm({ ...whForm, parentWarehouseId: e.target.value })}>
                <option value="">None</option>
                {warehouses.filter((w) => w.is_group || !w.parent_warehouse_id).map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={whForm.isGroup}
                onChange={(e) => setWhForm({ ...whForm, isGroup: e.target.checked })} />
              Group warehouse (holds children, no direct stock)
            </label>
            <button disabled={busy || !whForm.name}
              onClick={() => void post(`/api/inventory/warehouses?${qs()}`, {
                name: whForm.name, code: whForm.code || undefined,
                parentWarehouseId: whForm.parentWarehouseId || undefined,
                branchId: whForm.branchId || undefined,
                type: whForm.type, isGroup: whForm.isGroup,
              }, "Warehouse created", () => setShowWh(false))}
              className="w-full rounded bg-emerald-600 py-2 text-sm hover:bg-emerald-500 disabled:opacity-50">
              {busy ? "Saving…" : "Create warehouse"}
            </button>
          </div>
        </div>
      )}

      {showLc && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-theme-overlay">
          <div className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-lg border border-theme-border bg-theme-surface p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">New landed-cost voucher</h2>
              <button onClick={() => setShowLc(false)}><X className="h-4 w-4" /></button>
            </div>
            <p className="text-sm text-theme-text-secondary">
              Allocates freight/customs onto received items — inventory value rises and a payable posts to GL.
            </p>
            <div className="grid grid-cols-2 gap-2">
              <input className="rounded bg-theme-muted px-3 py-2 text-sm" placeholder="Reference (PO / bill / GRN id)"
                value={lcForm.referenceId} onChange={(e) => setLcForm({ ...lcForm, referenceId: e.target.value })} />
              <label className="text-xs text-theme-text-secondary">Charge type
                <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                  value={lcForm.chargeType} onChange={(e) => setLcForm({ ...lcForm, chargeType: e.target.value })}>
                  <option value="freight">Freight</option><option value="customs_duty">Customs duty</option>
                  <option value="insurance">Insurance</option><option value="other">Other</option>
                </select>
              </label>
              <label className="text-xs text-theme-text-secondary">Total amount
                <input type="number" className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                  value={lcForm.totalAmount} onChange={(e) => setLcForm({ ...lcForm, totalAmount: e.target.value })} />
              </label>
              <label className="text-xs text-theme-text-secondary">Allocate by
                <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                  value={lcForm.allocationMethod} onChange={(e) => setLcForm({ ...lcForm, allocationMethod: e.target.value })}>
                  <option value="value">Item value</option><option value="quantity">Quantity</option>
                  <option value="manual">Manual amounts</option>
                </select>
              </label>
            </div>
            <h3 className="text-xs font-semibold text-theme-text-primary">Items received</h3>
            {lcItems.map((it, i) => (
              <div key={i} className="grid grid-cols-[1fr_64px_96px_96px_24px] gap-2 items-center">
                <input className="rounded bg-theme-muted px-2 py-2 text-sm" placeholder="SKU"
                  value={it.sku} onChange={(e) => {
                    const ls = [...lcItems]; ls[i] = { ...it, sku: e.target.value }; setLcItems(ls);
                  }} />
                <input type="number" className="rounded bg-theme-muted px-2 py-2 text-sm" placeholder="Qty"
                  value={it.quantity} onChange={(e) => {
                    const ls = [...lcItems]; ls[i] = { ...it, quantity: e.target.value }; setLcItems(ls);
                  }} />
                <input type="number" className="rounded bg-theme-muted px-2 py-2 text-sm" placeholder="Unit cost"
                  value={it.unitCost} onChange={(e) => {
                    const ls = [...lcItems]; ls[i] = { ...it, unitCost: e.target.value }; setLcItems(ls);
                  }} />
                <input type="number" className="rounded bg-theme-muted px-2 py-2 text-sm"
                  placeholder={lcForm.allocationMethod === "manual" ? "Allocated" : "auto"}
                  disabled={lcForm.allocationMethod !== "manual"}
                  value={it.allocatedAmount} onChange={(e) => {
                    const ls = [...lcItems]; ls[i] = { ...it, allocatedAmount: e.target.value }; setLcItems(ls);
                  }} />
                {lcItems.length > 1 ? (
                  <button className="text-rose-400" onClick={() => setLcItems(lcItems.filter((_, j) => j !== i))}>
                    <X className="h-4 w-4" />
                  </button>
                ) : <span />}
              </div>
            ))}
            <button className="text-xs text-sky-400" onClick={() => setLcItems([...lcItems, emptyLcItem()])}>
              + add item
            </button>
            <button
              disabled={busy || !lcForm.referenceId || !Number(lcForm.totalAmount)
                || lcItems.some((it) => !it.sku || !Number(it.quantity))
                || (lcForm.allocationMethod === "manual" && lcItems.some((it) => !it.allocatedAmount))}
              onClick={() => void post(`/api/inventory/landed-cost?${qs()}`, {
                referenceId: lcForm.referenceId, chargeType: lcForm.chargeType,
                totalAmount: Number(lcForm.totalAmount), allocationMethod: lcForm.allocationMethod,
                items: lcItems.map((it) => ({
                  sku: it.sku, quantity: Number(it.quantity),
                  unitCost: Number(it.unitCost || 0),
                  allocatedAmount: it.allocatedAmount ? Number(it.allocatedAmount) : undefined,
                })),
              }, "Voucher posted — stock value updated", () => setShowLc(false))}
              className="w-full rounded bg-emerald-600 py-2 text-sm hover:bg-emerald-500 disabled:opacity-50">
              {busy ? "Posting…" : "Post voucher"}
            </button>
          </div>
        </div>
      )}

      {showReg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-theme-overlay">
          <div className="w-full max-w-sm rounded-lg border border-theme-border bg-theme-surface p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">{editReg ? "Edit POS register" : "New POS register"}</h2>
              <button onClick={() => { setShowReg(false); setEditReg(null); }}><X className="h-4 w-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input className="rounded bg-theme-muted px-3 py-2 text-sm uppercase" placeholder="Code (TILL-2)" disabled={Boolean(editReg)}
                value={regForm.code} onChange={(e) => setRegForm({ ...regForm, code: e.target.value.toUpperCase() })} />
              <input className="rounded bg-theme-muted px-3 py-2 text-sm" placeholder="Name"
                value={regForm.name} onChange={(e) => setRegForm({ ...regForm, name: e.target.value })} />
            </div>
            <label className="block text-xs text-theme-text-secondary">Warehouse (optional)
              <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                value={regForm.warehouseId} onChange={(e) => setRegForm({ ...regForm, warehouseId: e.target.value })}>
                <option value="">Default</option>
                {warehouses.filter((w) => !w.is_group && w.type !== "transit").map((w) => (
                  <option key={w.id} value={w.id}>{w.name}</option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-theme-text-secondary">Branch (imposes the sales branch)
              <select className="w-full rounded bg-theme-muted px-3 py-2 text-sm"
                value={regForm.branchId} onChange={(e) => setRegForm({ ...regForm, branchId: e.target.value })}>
                <option value="">None</option>
                {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
            <div className="block text-xs text-theme-text-secondary">Allowed tenders (none checked = all)
              <div className="mt-1 flex flex-wrap gap-3">
                {TENDER_METHODS.map((m) => (
                  <label key={m} className="flex items-center gap-1.5 text-sm">
                    <input type="checkbox" checked={regForm.tenders.includes(m)}
                      onChange={(e) => setRegForm({
                        ...regForm,
                        tenders: e.target.checked ? [...regForm.tenders, m] : regForm.tenders.filter((x) => x !== m),
                      })} />
                    {m.replace(/_/g, " ")}
                  </label>
                ))}
              </div>
            </div>
            <button disabled={busy || !regForm.code || !regForm.name}
              onClick={() => {
                if (editReg) {
                  void post(`/api/pos/registers?${qs()}`, {
                    id: editReg.id, name: regForm.name,
                    warehouseId: regForm.warehouseId || null,
                    branchId: regForm.branchId || null,
                    allowedTenders: regForm.tenders,
                  }, "Register updated", () => { setShowReg(false); setEditReg(null); setRegForm({ code: "", name: "", warehouseId: "", branchId: "", tenders: [] }); }, "PATCH");
                } else {
                  void post(`/api/pos/registers?${qs()}`, {
                    code: regForm.code, name: regForm.name,
                    warehouseId: regForm.warehouseId || undefined,
                    branchId: regForm.branchId || undefined,
                    allowedTenders: regForm.tenders.length ? regForm.tenders : undefined,
                  }, "Register created", () => setShowReg(false));
                }
              }}
              className="w-full rounded bg-emerald-600 py-2 text-sm hover:bg-emerald-500 disabled:opacity-50">
              {busy ? "Saving…" : editReg ? "Save register" : "Create register"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
