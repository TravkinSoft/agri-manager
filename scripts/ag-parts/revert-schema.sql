-- Run only after exporting the import audit and explicitly rolling back active batches.
begin;
lock table public.glbd_ag_parts, public.glbd_ag_imports in access exclusive mode;
do $$begin
 if exists(select from public.glbd_ag_parts) or exists(select from public.glbd_ag_imports where rolled_back_at is null)
 then raise exception 'Catalogue still contains cards or active imports; refusing schema reversal'; end if;
end$$;
drop function public.glbd_ag_browse(text,int,int),public.glbd_ag_sections();
drop function private.glbd_ag_import(jsonb),private.glbd_ag_undo(uuid);
drop table public.glbd_ag_import_rows,public.glbd_ag_imports,public.glbd_ag_parts,public.glbd_ag_categories;
drop function private.glbd_ag_bump_revision();
commit;
