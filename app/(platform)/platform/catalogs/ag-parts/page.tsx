"use client";

import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { supabase } from "@/lib/supabase/client";

type Section = {id: number; name: string; total: number};
type Part = {
  id: string; name: string; category_id: number | null; revision: number; total: number;
  article: string | null; candidate: string | null; brand: string | null;
  compatibility: string | null; description: string | null; barcode: string | null;
};
type Review = {line: number; original_name: string; marking: string | null; reason: string; first_line: number | null};
const labels = {article:"Артикул", brand:"Марка", compatibility:"Совместимость", description:"Описание"};
const fields = Object.keys(labels) as (keyof typeof labels)[];

export default function AgParts() {
  const [sections, setSections] = useState<Section[]>([]);
  const [selected, select] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [page, setPage] = useState(0);
  const [parts, setParts] = useState<Part[]>([]);
  const [review, setReview] = useState<Review[]>([]);
  const [total, setTotal] = useState(0);
  const [reviewCount, setReviewCount] = useState(0);
  const [batch, setBatch] = useState<string | null>(null);
  const [card, setCard] = useState<Part | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [refresh, reload] = useState(0);
  const isQueue = !term && selected === -2;

  useEffect(() => {
    const timer = window.setTimeout(() => {setTerm(query.trim()); setPage(0);}, 180);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let live = true;
    async function load() {
      const [groups, latest] = await Promise.all([
        supabase.rpc("glbd_ag_sections"),
        supabase.from("glbd_ag_imports").select("id,summary").is("rolled_back_at",null)
          .order("imported_at",{ascending:false}).limit(1).maybeSingle(),
      ]);
      if (!live) return;
      if (groups.error || latest.error) {
        setError("Не удалось загрузить разделы каталога."); setBusy(false); return;
      }
      setSections(((groups.data || []) as Section[]).sort((a,b)=>(a.id || 16)-(b.id || 16)));
      setBatch(latest.data?.id ?? null);
      setReviewCount(Number(latest.data?.summary?.review || 0));
    }
    void load();
    return () => {live = false;};
  }, [refresh]);

  useEffect(() => {
    let live = true;
    async function load() {
      setBusy(true); setParts([]); setReview([]); setTotal(0);
      if (isQueue && batch) {
        const res = await supabase.from("glbd_ag_import_rows").select("line,original_name,marking,reason,first_line",{count:"exact"})
          .eq("batch_id",batch).eq("outcome","review").order("line").range(page * 30,page * 30 + 29);
        if (!live) return;
        if (res.error) setError("Не удалось открыть очередь сверки.");
        else {setReview(res.data || []);setTotal(res.count || 0);}
      } else if (term || (selected !== null && selected >= 0)) {
        const res = await supabase.rpc("glbd_ag_browse",{q:term,category:term ? -1 : selected,page_number:page});
        if (!live) return;
        if (res.error) setError("Не удалось загрузить позиции каталога.");
        else {const rows = (res.data || []) as Part[];setParts(rows);setTotal(Number(rows[0]?.total || 0));}
      }
      if (live) setBusy(false);
    }
    void load();
    return () => {live=false;};
  }, [term, selected, batch, page, refresh, isQueue]);

  function toggle(id: number) {select(selected === id ? null : id);setPage(0);setError("");}
  async function save() {
    if (!card || !card.name.trim() || saving) return;
    setSaving(true); setDetailError("");
    const patch = {name:card.name.trim(), category_id:card.category_id, article:card.article?.trim()||null,
      brand:card.brand?.trim()||null,compatibility:card.compatibility?.trim()||null,description:card.description?.trim()||null};
    try {
      const res = await supabase.from("glbd_ag_parts").update(patch).eq("id",card.id).eq("revision",card.revision)
        .select("id,name,category_id,article,candidate,brand,compatibility,description,barcode,revision").maybeSingle();
      if (res.error || !res.data) {setDetailError("Сохранить не удалось. Проверьте доступ или откройте карточку заново: её могли изменить.");return;}
      setCard({...card,...res.data});setEditing(false);reload(n=>n+1);
    } finally {setSaving(false);}
  }
  const list = <div className="border-t px-3 py-2">
    {busy ? <p role="status">Загрузка…</p> : isQueue ? review.map(row=><div key={row.line} className="border-b py-2">
       <strong>{row.original_name}</strong><div className="text-sm text-muted-foreground">Строка {row.line} · {row.reason}{row.first_line && ` · См. строку ${row.first_line}`}</div>
    </div>) : parts.map(part=><button key={part.id} className="block w-full border-b py-2 text-left hover:underline"
      onClick={()=>{setCard(part);setEditing(false);setDetailError("");}}>{part.name}{part.article && <small className="ml-2 text-muted-foreground">{part.article}</small>}</button>)}
    {!busy && !total && !error && <p className="text-sm text-muted-foreground">Позиций не найдено.</p>}
    {(total>30 || page>0) && <div className="flex items-center justify-between pt-2"><Button variant="outline" disabled={page===0} onClick={()=>setPage(page-1)}>Назад</Button>
      <small>{page * 30 + 1}–{Math.min((page+1)*30,total)} из {total}</small><Button variant="outline" disabled={(page+1)*30>=total} onClick={()=>setPage(page+1)}>Далее</Button></div>}
  </div>;
  return <main className="mx-auto max-w-5xl space-y-4 p-4 md:p-6">
    <h1 className="text-2xl font-semibold">СХ-запчасти</h1>
    <label className="relative block"><Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground"/>
      <Input className="pl-9" aria-label="Поиск по названию или точному артикулу" placeholder="Название или точный артикул" value={query} onChange={e=>setQuery(e.target.value)}/></label>
    {error && <div role="alert">{error} <Button variant="outline" onClick={()=>{setError("");reload(n=>n+1);}}>Повторить</Button></div>}
    {!sections.length && !error && !term && <p role="status">Загрузка разделов…</p>}
    {term ? list : [...sections,{id:-2,name:"Очередь сверки 1С",total:reviewCount}].map(s=><section key={s.id} className="overflow-hidden rounded-lg border bg-card">
      <button aria-expanded={selected===s.id} className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left" onClick={()=>toggle(s.id)}>
       {selected===s.id ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}<span className="flex-1">{s.name}</span><span className="text-sm text-muted-foreground">{s.total}</span></button>
       {selected===s.id && list}</section>)}
    <Dialog open={!!card} onOpenChange={open=>{if (!open && !saving) setCard(null);}}><DialogContent className="max-h-[90vh] overflow-auto">
      <DialogHeader><DialogTitle>{editing ? "Редактирование позиции" : card?.name}</DialogTitle></DialogHeader>
      {card && (editing ? <form className="space-y-3" onSubmit={e=>{e.preventDefault();void save();}}>
        <label className="block">Наименование<Input required value={card.name} onChange={e=>setCard({...card,name:e.target.value})}/></label>
        <label className="block">Категория<select className="mt-1 block w-full rounded border p-2" value={card.category_id || 0} onChange={e=>setCard({...card,category_id:Number(e.target.value)||null})}>
          {sections.map(s=><option value={s.id} key={s.id}>{s.name}</option>)}</select></label>
        {fields.map(k=><label className="block" key={k}>{labels[k]}<Input value={card[k]||""} onChange={e=>setCard({...card,[k]:e.target.value})}/></label>)}
        {detailError && <p role="alert">{detailError}</p>}<Button disabled={saving}>{saving?"Сохранение…":"Сохранить"}</Button>
      </form> : <div className="space-y-3">
        <p>{sections.find(s=>s.id===(card.category_id||0))?.name}</p>
        <dl className="grid grid-cols-2 gap-2">{fields.map(k=><div key={k}><dt className="text-sm text-muted-foreground">{labels[k]}</dt><dd>{card[k]||"Не указано"}</dd></div>)}
          {card.candidate && <div><dt className="text-sm text-muted-foreground">Маркировка на проверку</dt><dd>{card.candidate}</dd></div>}
          {card.barcode && <div><dt>Штрихкод</dt><dd>{card.barcode}</dd></div>}</dl><Button onClick={()=>setEditing(true)}>Редактировать</Button>
        <Button asChild variant="outline"><Link href={`/mtm?glbdPart=${encodeURIComponent(card.id)}`}>Связать со складским товаром МТМ</Link></Button>
      </div>)}
    </DialogContent></Dialog>
  </main>;
}
