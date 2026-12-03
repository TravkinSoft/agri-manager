"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import type { MtmCatalogItem } from "@/lib/mtm/types";
import { bindGlbdPart, getGlbdPart, type GlbdPart } from "@/lib/services/mtm";

type Props = {
  companyId: string;
  partId: string;
  item: MtmCatalogItem | null;
  blocked: boolean;
  onBound: (item: MtmCatalogItem) => void;
  onBusy: (busy: boolean) => void;
};

export function GlbdBinding({ companyId, partId, item, blocked, onBound, onBusy }: Props) {
  const [source, setSource] = useState<GlbdPart | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setSource(null);
    setError("");
    getGlbdPart(companyId, partId, controller.signal).then((part) => {
      if (!controller.signal.aborted) setSource(part);
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [companyId, partId]);

  async function bind() {
    if (!source || !item || blocked || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    onBusy(true);
    setError("");
    try {
      const result = await bindGlbdPart(companyId, source, item);
      onBound(result.item);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить связь.");
    } finally {
      inFlight.current = false;
      setSaving(false);
      onBusy(false);
    }
  }

  return <section aria-label="Связь с ГЛБД" className="space-y-2 rounded-md border p-4">
    <h2 className="font-semibold">Связь детали ГЛБД со складским товаром</h2>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {source ? <>
      <p>Карточка ГЛБД: {source.name}{source.article ? " · " + source.article : ""}</p>
      <p className="break-all text-xs text-muted-foreground">ID {source.id} · версия {source.revision}</p>
      {item ? <p>Складской товар: {item.product.name} · {item.product.base_uom} · {item.product_id}</p>
        : <p>Выберите карточку МТМ или существующий товар через «Добавить из каталога Flow».</p>}
      {item?.glbd_ag_part_id === source.id ? <p role="status">Связь сохранена.</p>
        : <Button type="button" onClick={bind} disabled={!item || item.product.type !== "material" || Boolean(item.glbd_ag_part_id) || blocked || saving}>
            {saving ? "Сохранение…" : "Подтвердить связь"}
          </Button>}
      <p className="text-sm"><Link className="underline" href="/warehouses/manage" target="_blank" rel="noopener noreferrer">Управление складскими товарами</Link></p>
    </> : !error && <p role="status">Загрузка карточки ГЛБД…</p>}
  </section>;
}
