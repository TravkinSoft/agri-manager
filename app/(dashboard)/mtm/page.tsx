"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useAuth } from "@/lib/contexts/auth-context";
import { useLanguage } from "@/lib/contexts/language-context";
import { canAccessPath } from "@/lib/auth/role-access";
import { getWarehouses, getInventoryBalances } from "@/lib/services/warehouses";
import { supabase } from "@/lib/supabase/client";
import type { InventoryBalance, Warehouse } from "@/lib/types/warehouse";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Part = { id: string; name: string; article: string | null; brand: string | null; total: number };
const pageSize = 30;

function PartsSearch() {
  const [input, setInput] = useState("");
  const [search, setSearch] = useState({ term: "", page: 0 });
  const [parts, setParts] = useState<Part[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!search.term) return;
    const controller = new AbortController();
    async function read() {
      try {
        const { data, error } = await supabase.rpc("glbd_ag_browse", {
          q: search.term, category: -1, page_number: search.page,
        }).abortSignal(controller.signal);
        if (error) throw error;
        if (!controller.signal.aborted) setParts(data as Part[] || []);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setPending(false);
      }
    }
    void read();
    return () => controller.abort();
  }, [search]);

  function find(term: string, page: number) {
    setParts([]);
    setError(false);
    setPending(Boolean(term));
    setSearch({ term, page });
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    find(input.trim(), 0);
  }
  const total = Number(parts[0]?.total || 0);
  return <section aria-labelledby="parts-title" className="space-y-3 rounded-lg border p-4">
    <h2 id="parts-title" className="text-lg font-semibold">Справочник запчастей ГЛБД</h2>
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <label className="flex-1 space-y-1">Название или артикул
        <Input value={input} onChange={e => setInput(e.target.value)} maxLength={200} />
      </label>
      <Button type="submit" disabled={!input.trim()}>Найти</Button>
    </form>
    {pending ? <p role="status">Поиск…</p> : error ? <p role="alert">Не удалось загрузить справочник. Повторите поиск.</p> :
      search.term && (parts.length ? <>
        <ul className="divide-y">{parts.map(part => <li key={part.id} className="py-2">
          <strong>{part.name}</strong><div className="text-sm text-muted-foreground">{[part.article, part.brand].filter(Boolean).join(" · ")}</div>
        </li>)}</ul>
        {total > pageSize && <div className="flex items-center gap-3">
          <Button variant="outline" disabled={!search.page} onClick={() => find(search.term, search.page - 1)}>Назад</Button>
          <span>{search.page * pageSize + 1}–{search.page * pageSize + parts.length} из {total}</span>
          <Button variant="outline" disabled={(search.page + 1) * pageSize >= total} onClick={() => find(search.term, search.page + 1)}>Далее</Button>
        </div>}
      </> : <p role="status">Запчастей по этому запросу не найдено.</p>)}
  </section>;
}

function StockView({ companyId }: { companyId: string }) {
  const { language } = useLanguage();
  const [stores, setStores] = useState<Warehouse[] | null>(null);
  const [storeError, setStoreError] = useState(false);
  const [warehouseId, setWarehouseId] = useState("");
  const [balances, setBalances] = useState<InventoryBalance[] | null>(null);
  const [balanceError, setBalanceError] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setStores(null);
    setStoreError(false);
    getWarehouses(companyId, false, language, { signal: controller.signal }).then(rows => {
      if (!controller.signal.aborted) {
        const available = rows.filter(row => row.warehouse_type === "universal" && (row.place_type ?? "WAREHOUSE") === "WAREHOUSE");
        setStores(available);
        setWarehouseId(id => available.some(row => row.id === id) ? id : "");
      }
    }).catch(() => { if (!controller.signal.aborted) setStoreError(true); });
    return () => controller.abort();
  }, [companyId, language, reload]);

  const selectedId = stores?.find(store => store.id === warehouseId)?.id;
  useEffect(() => {
    setBalances(null);
    setBalanceError(false);
    if (!selectedId) return;
    const controller = new AbortController();
    getInventoryBalances(companyId, language, { warehouseId: selectedId, signal: controller.signal }).then(rows => {
      if (!controller.signal.aborted) setBalances(rows.filter(row =>
        row.warehouse_id === selectedId && row.product_type === "material" && row.batch_class === "material"));
    }).catch(() => { if (!controller.signal.aborted) setBalanceError(true); });
    return () => controller.abort();
  }, [companyId, language, selectedId, reload]);

  return <section aria-labelledby="stock-title" className="space-y-3 rounded-lg border p-4">
    <div className="flex items-center justify-between gap-3"><h2 id="stock-title" className="text-lg font-semibold">Материалы на складе</h2>
      <Button variant="outline" onClick={() => setReload(value => value + 1)}>Обновить</Button></div>
    {storeError ? <p role="alert">Не удалось загрузить склады хозяйства.</p> :
      stores === null ? <p role="status">Загрузка складов…</p> :
      !stores.length ? <p>Нет доступных универсальных складов в этом хозяйстве.</p> :
      <label className="grid gap-1">Склад для просмотра
        <select className="rounded-md border bg-background p-2" value={warehouseId}
          onChange={e => { setBalances(null); setBalanceError(false); setWarehouseId(e.target.value); }}>
          <option value="">Выберите склад</option>
          {stores.map(store => <option key={store.id} value={store.id}>{store.name}</option>)}
        </select>
      </label>}
    {selectedId && (balanceError ? <p role="alert">Не удалось загрузить остатки. Нажмите «Обновить».</p> :
      balances === null ? <p role="status">Загрузка остатков…</p> :
      !balances.length ? <p>В складском журнале нет ненулевых остатков по товарам типа «Материал» на выбранном складе.</p> :
      <div className="overflow-x-auto"><table className="w-full text-sm"><caption className="sr-only">Остатки материалов по складскому журналу</caption>
        <thead><tr><th scope="col" className="text-left">Товар</th><th scope="col" className="text-right">Остаток</th><th scope="col" className="text-right">Ед.</th></tr></thead>
        <tbody>{balances.map(row => <tr key={[row.product_id, row.unit, row.batch_class].join("/")} className="border-t">
          <td className="py-2">{row.identity_name || row.product_name}</td><td className="text-right">{row.quantity}</td>
          <td className="text-right">{({ pcs: "шт.", kg: "кг", l: "л" } as Record<string,string>)[row.unit] || row.unit}</td></tr>)}</tbody>
      </table></div>)}
  </section>;
}

export default function MtmPage() {
  const { profile, loading } = useAuth();
  if (loading) return <p role="status">Проверка доступа…</p>;
  if (!profile || profile.is_impersonating || !canAccessPath(profile.role, "/mtm")) return <p role="alert">Раздел МТМ недоступен в этом сеансе.</p>;
  const companyId = profile.context_company_id || profile.company_id;
  if (!companyId) return <p>Выберите хозяйство для работы с МТМ.</p>;
  return <main key={[profile.id, profile.role, companyId].join("/")} className="mx-auto max-w-4xl space-y-4">
    <header><h1 className="text-2xl font-semibold">Склад МТМ</h1>
      <p className="text-muted-foreground">Доступен просмотр. Приход, выдача на технику и возврат пока закрыты.</p></header>
    {canAccessPath(profile.role, "/warehouses") ? <StockView companyId={companyId} /> :
      <p>Для просмотра остатков нужен штатный доступ к складам хозяйства.</p>}
    {profile.role === "global_admin" && <PartsSearch />}
  </main>;
}
