import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderWithI18n } from "../test/i18n";
import { DocumentTranslation } from "./document-translation";

const api=vi.hoisted(()=>({listAgents:vi.fn(),createDocumentTranslation:vi.fn(),getDocumentTranslation:vi.fn(),cancelDocumentTranslation:vi.fn()}));
const auth=vi.hoisted(()=>({user:{id:"alice"}}));
const picked=vi.hoisted(()=>({quote:"Hello",prefix:"",suffix:" world"}));
vi.mock("@multica/core/api",()=>({api}));
vi.mock("@multica/core/auth",()=>({useAuthStore:Object.assign((fn:(state:typeof auth)=>unknown)=>fn(auth),{getState:()=>auth})}));
vi.mock("./document-anchor-range",()=>({documentAnchorSelection:()=>picked}));
let client:QueryClient;
beforeEach(()=>{
  vi.clearAllMocks();auth.user={id:"alice"};Object.assign(picked,{quote:"Hello",prefix:"",suffix:" world"});
  client=new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
  api.listAgents.mockResolvedValue([{id:"agent",name:"Translator"}]);
});
afterEach(()=>{cleanup();client.clear();window.getSelection()?.removeAllRanges();});
function mount(){
  return renderWithI18n(<QueryClientProvider client={client}><DocumentTranslation actorId="alice" workspaceId="ws" documentId="doc" body="Hello world" version={2}><div data-document-reading-content=""><div data-rich-content=""><p>Hello world</p></div><div data-rich-content=""><p>Another block</p></div></div></DocumentTranslation></QueryClientProvider>);
}
async function select(){
  const paragraph=screen.getByText("Hello world");
  const range=document.createRange();range.setStart(paragraph.firstChild!,0);range.setEnd(paragraph.firstChild!,5);
  window.getSelection()!.removeAllRanges();window.getSelection()!.addRange(range);
  fireEvent.mouseUp(paragraph);
  await screen.findByRole("option",{name:"Translator"});
  fireEvent.change(screen.getByLabelText("Agent"),{target:{value:"agent"}});
}
it("shows the original beside the result and removes it after permission failure",async()=>{
  const id=crypto.randomUUID();
  api.createDocumentTranslation.mockResolvedValue({task_id:id,status:"queued"});
  api.getDocumentTranslation.mockResolvedValue({task_id:id,status:"completed",quote:"Hello",target_language:"zh",output:"你好"});
  mount();await select();
  fireEvent.change(screen.getByLabelText("Target language code"),{target:{value:"zh"}});
  fireEvent.click(screen.getByRole("button",{name:"Translate selection"}));
  await screen.findByText("你好");
  expect(api.createDocumentTranslation).toHaveBeenCalledWith("doc",{agent_id:"agent",source_version:2,block_id:"",quote:"Hello",start:0,end:5,target_language:"zh"},"ws");
  api.getDocumentTranslation.mockRejectedValue(new Error("forbidden"));
  await act(()=>client.invalidateQueries({queryKey:["documents","ws","doc","translation"]}));
  await screen.findByRole("alert");expect(screen.queryByText("你好")).toBeNull();
});
it("ignores a response after selecting new text or unmounting",async()=>{
  let resolve!:(value:{task_id:string;status:string})=>void;
  api.createDocumentTranslation.mockImplementation(()=>new Promise(done=>{resolve=done;}));
  const view=mount();await select();fireEvent.click(screen.getByRole("button",{name:"Translate selection"}));
  await waitFor(()=>expect(api.createDocumentTranslation).toHaveBeenCalledTimes(1));
  Object.assign(picked,{quote:"world",prefix:"Hello ",suffix:""});await select();
  await act(async()=>resolve({task_id:crypto.randomUUID(),status:"queued"}));
  expect(api.getDocumentTranslation).not.toHaveBeenCalled();
  await waitFor(()=>expect(screen.getByRole("button",{name:"Translate selection"})).toBeEnabled());
  fireEvent.click(screen.getByRole("button",{name:"Translate selection"}));
  await waitFor(()=>expect(api.createDocumentTranslation).toHaveBeenCalledTimes(2));
  view.unmount();await act(async()=>resolve({task_id:crypto.randomUUID(),status:"queued"}));
  expect(api.getDocumentTranslation).not.toHaveBeenCalled();
});

it("keeps the task when a toolbar mouseup occurs before cancellation",async()=>{
  const id=crypto.randomUUID();
  api.createDocumentTranslation.mockResolvedValue({task_id:id,status:"queued"});
  api.getDocumentTranslation.mockResolvedValue({task_id:id,status:"queued",quote:"Hello",target_language:"en",output:""});
  api.cancelDocumentTranslation.mockResolvedValue({task_id:id,status:"cancelled"});
  mount();await select();fireEvent.click(screen.getByRole("button",{name:"Translate selection"}));
  const cancel=await screen.findByRole("button",{name:"Cancel translation"});
  api.getDocumentTranslation.mockResolvedValue({task_id:id,status:"cancelled",quote:"Hello",target_language:"en",output:""});
  fireEvent.mouseUp(cancel);fireEvent.click(cancel);
  await waitFor(()=>expect(api.cancelDocumentTranslation).toHaveBeenCalledWith("doc",id,"ws"));
  await screen.findByText("Cancelled");
});

it("clears the previous translation selection when keyboard selection crosses blocks", async () => {
  mount();
  await select();
  const translate = screen.getByRole("button", { name: "Translate selection" });
  expect(translate).toBeEnabled();
  const start = screen.getByText("Hello world");
  const end = screen.getByText("Another block");
  const range = document.createRange();
  range.setStart(start.firstChild!, 0);
  range.setEnd(end.firstChild!, 4);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  fireEvent.keyUp(end, { key: "ArrowDown", shiftKey: true });

  expect(translate).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Select saved text within one block");
  fireEvent.click(translate);
  expect(api.createDocumentTranslation).not.toHaveBeenCalled();
  await select();
  expect(translate).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
});
