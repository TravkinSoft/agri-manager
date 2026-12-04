"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/lib/contexts/auth-context";
import { getFieldDisplayName, getFieldMetadata, getFieldTechnicalKey } from "@/lib/fields/display";
import { supabase } from "@/lib/supabase/client";

type Crop = { id: string; name: string };
type Use = "crop" | "fallow" | "perennial";
type Allocation = { kind: Use; cropId: string | null; area: number };
type Field = {
  id: string; name: string; notes: string | null; referenceArea: number; availableArea: number;
  revision: number; rows: Allocation[]; perennials: string[];
  history: { year: number; label: string; area: number; cropId: string | null }[];
};
type Draft = { year: number; fields: Field[]; crops: Crop[] };
const hectares = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 4 });

function fieldOptions(fields: Field[]) {
  const options = fields.map(field => {
    const name = getFieldDisplayName(field);
    return { field, name, label: `${name} · ${hectares.format(field.referenceArea)} га` };
  });
  function distinguishTies(detail: (field: Field) => string | undefined) {
    const counts = new Map<string, number>();
    for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
    for (const option of options) {
      if (counts.get(option.label) === 1) continue;
      const suffix = detail(option.field);
      if (suffix && suffix !== "—" && suffix !== option.name && !option.label.endsWith(` · ${suffix}`)) {
        option.label += ` · ${suffix}`;
      }
    }
  }
  distinguishTies(f => f.notes?.split(/[\r\n;]/).map(line => line.trim())
    .find(line => /^(?:бригада|участок|отделение)\s+\S/iu.test(line)));
  distinguishTies(f => getFieldTechnicalKey({ name: getFieldMetadata(f)?.resolved_field_name }));
  distinguishTies(getFieldTechnicalKey);
  distinguishTies(f => `ID ${f.id}`);
  return options;
}

export function SeasonPreparation({ harvestYear }: { harvestYear: string }) {
  const { profile, loading } = useAuth();
  if (!/^20\d\d$/.test(harvestYear)) return <p role="alert">Неизвестный сезон.</p>;
  let content;
  if (loading) content = <p role="status">Загружаем профиль…</p>;
  else if (!profile?.company_id || !["agronomist", "company_admin"].includes(profile.role)) {
    content = <p role="alert">Для подготовки сезона нужен доступ агронома или администратора хозяйства.</p>;
  } else {
    content = <Preparation key={`${profile.id}/${profile.company_id}/${harvestYear}`}
      year={Number(harvestYear)} company={profile.company_id} />;
  }
  return <section className="mx-auto max-w-4xl space-y-5">
    <Link href="/crop-structure" className="text-sm underline">К структуре текущего сезона</Link>
    <h1 className="text-2xl font-semibold">Черновик сезона {harvestYear}</h1>
    {content}
  </section>;
}

function Preparation({ year, company }: { year: number; company: string }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, select] = useState("");
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12000);
    setError("");
    async function openDraft() {
      try {
        const { data, error } = await supabase.rpc("open_season_preparation", {
          p_year: year, p_company_id: company,
        }).abortSignal(controller.signal);
        if (!active) return;
        if (error) throw new Error(error.message);
        const value = data as Draft | null;
        if (value?.year !== year || !Array.isArray(value.fields) || !Array.isArray(value.crops)) {
          throw new Error("Получены неполные данные плана.");
        }
        setDraft(value);
        select(value.fields[0]?.id || "");
      } catch (cause) {
        if (active) setError(controller.signal.aborted ? "Истекло время ожидания." :
          cause instanceof Error ? cause.message : "Проверьте соединение.");
      } finally {
        window.clearTimeout(timeout);
      }
    }
    void openDraft();
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [company, year, attempt]);
  const field = draft?.fields.find(row => row.id === selected);
  return <>
    {error && <div role="alert">Не удалось открыть черновик сезона {year}. {error} <Button variant="outline" onClick={() => retry(attempt + 1)}>Повторить</Button></div>}
    {!draft && !error && <p role="status">Открываем план хозяйства…</p>}
    {draft && !draft.fields.length && <p>В хозяйстве нет действующих полей для планирования.</p>}
    {draft && field && <>
      <label className="block">Поле
        <select aria-label="Поле" className="block h-10 w-full rounded-md border bg-background px-3" value={selected}
          onChange={e => {
            if (dirty && !window.confirm("Отменить несохранённые изменения поля?")) return;
            setDirty(false); select(e.target.value);
          }}>
          {fieldOptions(draft.fields).map(({field, label}) => <option key={field.id} value={field.id}>{label}</option>)}
        </select>
      </label>
      <FieldEditor key={field.id} field={field} crops={draft.crops} year={year} company={company}
        onDirty={setDirty} onSaved={updated => {
          setDraft(current => current && ({ ...current, fields: current.fields.map(f => f.id === updated.id ? updated : f) }));
        }} />
    </>}
  </>;
}

function FieldEditor({ field, crops, year, company, onDirty, onSaved }: {
  field: Field; crops: Crop[]; year: number; company: string;
  onDirty: (dirty: boolean) => void; onSaved: (field: Field) => void;
}) {
  const [available, setAvailable] = useState(String(field.availableArea));
  const [rows, setRows] = useState(field.rows);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const total = rows.reduce((sum, row) => sum + row.area, 0);
  const availableHa = Number(available);
  const invalid = !available.trim() || !Number.isFinite(availableHa) || availableHa < 0 ||
    availableHa > field.referenceArea || Number(total.toFixed(4)) > availableHa ||
    rows.some(row => row.area <= 0 || (row.kind !== "fallow" && !row.cropId));
  const dirty = field.availableArea !== availableHa || JSON.stringify(field.rows) !== JSON.stringify(rows);
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  function changeRow(index: number, patch: Partial<Allocation>) {
    setMessage("");
    setRows(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }
  async function save() {
    setSaving(true); setMessage("");
    try {
      const { data, error } = await supabase.rpc("save_season_preparation_field", {
        p_company_id: company, p_year: year, p_field_id: field.id,
        p_revision: field.revision, p_available_area: availableHa, p_rows: rows,
      });
      if (error) throw new Error(error.message);
      onSaved({ ...field, availableArea: availableHa, rows, revision: Number(data) });
      setMessage("Черновик сохранён");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Не удалось сохранить план");
    } finally { setSaving(false); }
  }
  return <fieldset disabled={saving} className="space-y-4 rounded-lg border p-4">
    <legend className="px-1 font-semibold">{getFieldDisplayName(field)}</legend>
    <p>Площадь поля при подготовке: {hectares.format(field.referenceArea)} га</p>
    <div><h2 className="font-medium">Предшественники по истории поля</h2>
      {field.history.length ? <ul>{field.history.map((h, i) =>
        <li key={i}>{h.year} · {h.label} · {hectares.format(h.area)} га</li>
      )}</ul> : <p>В истории нет подтверждённой культуры или пара.</p>}
    </div>
    <label className="block">Доступно в {year}, га
      <Input type="number" min="0" step="0.0001" max={field.referenceArea} value={available}
        onChange={e => { setAvailable(e.target.value); setMessage(""); }} />
    </label>
    {rows.map((row, i) => <fieldset className="grid gap-3 rounded border p-3 sm:grid-cols-3" key={i}>
      <legend className="px-1">Участок {i + 1}</legend>
      <label>Использование<select aria-label="Использование" className="block w-full rounded border bg-background p-2" value={row.kind}
        onChange={e => changeRow(i, { kind: e.target.value as Use, cropId: null })}>
        <option value="crop">Культура</option><option value="fallow">Пар</option><option value="perennial">Продолжение травостоя</option>
      </select></label>
      {row.kind !== "fallow" && <label>Культура<select aria-label="Культура" className="block w-full rounded border bg-background p-2" value={row.cropId || ""}
        onChange={e => changeRow(i, { cropId: e.target.value || null })}>
        <option value="">Выберите культуру</option>
        {crops.filter(c => row.kind !== "perennial" || field.perennials.includes(c.id)).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select></label>}
      <label>Площадь, га<Input type="number" min="0.0001" step="0.0001" value={row.area || ""}
        onChange={e => changeRow(i, { area: Number(e.target.value) })} /></label>
      <Button type="button" variant="ghost" onClick={() => { setRows(rows.filter((_, j) => j !== i)); setMessage(""); }}>Удалить участок</Button>
    </fieldset>)}
    <Button variant="outline" onClick={() => { setRows([...rows, { kind: "crop", cropId: null, area: 0 }]); setMessage(""); }}>Добавить участок</Button>
    <p>Запланировано {hectares.format(total)} из {hectares.format(availableHa)} га</p>
    {invalid && <p role="alert">Проверьте культуры и площади участков. План должен укладываться в доступную площадь.</p>}
    <Button disabled={!dirty || invalid || saving} onClick={save}>Сохранить черновик</Button>
    {message && <span role="status" className="ml-2">{message}</span>}
  </fieldset>;
}
