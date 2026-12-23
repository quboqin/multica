"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { agentListOptions } from "@multica/core/workspace/queries";
import { translationSelection } from "@multica/core/documents/translation";
import type { DocumentTranslationInput } from "@multica/core/documents/schema";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { documentAnchorSelection } from "./document-anchor-range";
import { useT } from "../i18n";

export function DocumentTranslation({actorId,workspaceId,documentId,body,version,children}: {
  actorId:string; workspaceId:string; documentId:string; body:string; version:number; children:ReactNode;
}) {
  const {t}=useT("issues");
  const root=useRef<HTMLDivElement>(null);
  const generation=useRef(0);
  const [selection,setSelection]=useState<ReturnType<typeof translationSelection>>(null);
  const [agentId,setAgentId]=useState("");
  const [language,setLanguage]=useState("en");
  const [taskId,setTaskId]=useState("");
  const [failed,setFailed]=useState(false);
  const agents=useQuery(agentListOptions(workspaceId));
  const create=useMutation({mutationFn:({input,workspaceId}:{input:DocumentTranslationInput;workspaceId:string})=>api.createDocumentTranslation(documentId,input,workspaceId)});
  const cancel=useMutation({mutationFn:()=>api.cancelDocumentTranslation(documentId,taskId,workspaceId)});
  const result=useQuery({queryKey:["documents",workspaceId,documentId,"translation",actorId,taskId],
    queryFn:({signal})=>api.getDocumentTranslation(documentId,taskId,workspaceId,signal),
    enabled:!!taskId,retry:false,refetchInterval:3000,gcTime:0});
  useEffect(()=>{
    generation.current += 1;
    setTaskId("");setSelection(null);setFailed(false);
    return()=>{generation.current += 1;};
  },[actorId,workspaceId,documentId,body,version]);
  const capture=(event:{target:EventTarget|null})=>{
    const target=event.target instanceof Element ? event.target : null;
    if(!target?.closest("[data-document-reading-content]") || target.closest("button,input,select,textarea,[role=button]")) return;
    const range=window.getSelection();
    if (!range || range.isCollapsed || !range.rangeCount) return;
    // A new range supersedes the previous quote even when it cannot be translated.
    const element = range.anchorNode instanceof Element ? range.anchorNode : range.anchorNode?.parentElement;
    const block = element?.closest<HTMLElement>("[data-document-block-id]") ?? element?.closest<HTMLElement>(".tiptap,[data-rich-content]");
    let next: ReturnType<typeof translationSelection> = null;
    if (block && root.current?.contains(block) && element?.closest("[data-document-reading-content]") && block.contains(range.focusNode)) {
      const picked = documentAnchorSelection(block, range.getRangeAt(0));
      try {
        if (picked) next = translationSelection(body, block.dataset.documentBlockId ?? "", picked);
      } catch { /* Preserve unsupported source. */ }
    }
    generation.current++;setTaskId("");setSelection(next);setFailed(!next);
  };
  const start=async()=>{
    if(!selection||!agentId) return;
    const current=++generation.current;setFailed(false);setTaskId("");
    try {
      const response=await create.mutateAsync({input:{...selection,source_version:version,agent_id:agentId,target_language:language},workspaceId});
      if(current===generation.current && useAuthStore.getState().user?.id===actorId) setTaskId(response.task_id);
    } catch {if(current===generation.current) setFailed(true);}
  };
  const output=result.isError ? undefined : result.data;
  const running=!!taskId && !["completed","failed","cancelled"].includes(output?.status ?? "");
  const cancelRequest=async()=>{
    const current=generation.current;
    try {await cancel.mutateAsync();if(current===generation.current) await result.refetch();}
    catch {if(current===generation.current) setFailed(true);}
  };
  return <div ref={root} onMouseUp={capture} onKeyUp={capture}>
    <div className="mb-3 flex flex-wrap items-center gap-2 print:hidden">
      <select className="h-8 max-w-48 rounded-md border bg-background px-2 text-body" aria-label={t(($)=>$.document_translation.agent)} value={agentId} onChange={event=>setAgentId(event.target.value)}>
        <option value="">{t(($)=>$.document_translation.agent)}</option>
        {(agents.data ?? []).filter(agent=>!agent.archived_at).map(agent=><option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
      <Input className="h-8 w-28" aria-label={t(($)=>$.document_translation.language)} value={language} onChange={event=>setLanguage(event.target.value)} />
      <Button size="sm" variant="outline" aria-busy={create.isPending} disabled={!selection||!agentId||create.isPending} onClick={()=>void start()}>{t(($)=>$.document_translation.translate)}</Button>
      {running && <Button size="sm" variant="ghost" aria-busy={cancel.isPending} disabled={cancel.isPending} onClick={()=>void cancelRequest()}>{t(($)=>$.document_translation.cancel)}</Button>}
      {taskId && <Button size="sm" variant="ghost" onClick={()=>{generation.current++;setTaskId("");}}>{t(($)=>$.document_translation.close)}</Button>}
    </div>
    {selection && <p className="mb-2 text-caption text-muted-foreground print:hidden">{t(($)=>$.document_translation.permission)}</p>}
    {(failed||result.isError) && <p role="alert" className="mb-2 print:hidden">{selection ? t(($) => $.document_translation.failed) : t(($) => $.document_translation.invalid_selection)}</p>}
    {taskId && !result.isError && <section aria-label={t(($)=>$.document_translation.result)} className="mb-4 grid gap-3 rounded-md border p-3 print:hidden md:grid-cols-2">
      <div><h2 className="mb-2 text-label">{t(($)=>$.document_translation.original)}</h2><p className="whitespace-pre-wrap">{output?.quote ?? selection?.quote}</p></div>
      <div><h2 className="mb-2 text-label">{t(($)=>$.document_translation.result)}</h2><p role="status" className="whitespace-pre-wrap">{output?.status==="completed" ? output.output : output?.status==="failed" ? t(($)=>$.document_translation.failed) : output?.status==="cancelled" ? t(($)=>$.document_translation.cancelled) : t(($)=>$.document_translation.pending)}</p></div>
    </section>}
    {children}
  </div>;
}
