// @vitest-environment node
import { expect, it } from "vitest";
import { translationSelection } from "./translation";
import { DocumentTranslationSchema } from "./schema";
import { createColumns, readColumns, writeColumns } from "./columns";
import { documentBlock, documentFence, documentSourceHeader } from "./source";

it("resolves exact saved selection with context and refuses ambiguous or changed quotes", () => {
  expect(translationSelection("你好 world", "", { quote: "你好", prefix: "", suffix: " world" })).toEqual({block_id:"",quote:"你好",start:0,end:2});
  expect(translationSelection("same same", "", { quote:"same",prefix:"",suffix:"" })).toBeNull();
  expect(translationSelection("other", "", { quote:"same",prefix:"",suffix:"" })).toBeNull();
});
it("resolves a UTF-16 selection inside a stable column block without including siblings", () => {
  const blockId = crypto.randomUUID();
  const raw = createColumns(), model = readColumns(raw);
  const nested = documentSourceHeader + "\n\n" + documentBlock(blockId, "Before 😀 **你好** after");
  const columns = writeColumns(raw, model.columns.map((column, i) => i ? column : { ...column, body: nested }));
  const source = documentSourceHeader + "\n\n" + documentBlock(model.id, documentFence("multica-columns", columns));
  expect(translationSelection(source, blockId, {quote:"你好",prefix:"Before 😀 ",suffix:" after"}))
    .toEqual({block_id:blockId,quote:"你好",start:10,end:12});
  expect(translationSelection(source, model.id, {quote:"你好",prefix:"",suffix:""})).toBeNull();
  expect(translationSelection(source, crypto.randomUUID(), {quote:"你好",prefix:"",suffix:""})).toBeNull();
});
it("rejects selections above the UTF-8 byte budget", () => {
  const quote = "你".repeat(1366);
  expect(translationSelection(quote, "", {quote,prefix:"",suffix:""})).toBeNull();
});
it("fails malformed translation identities and handles unknown status without inventing success", () => {
  const value={task_id:crypto.randomUUID(),status:"future",quote:"a",target_language:"zh"};
  expect(DocumentTranslationSchema.parse(value)).toMatchObject({status:"unknown",output:""});
  expect(DocumentTranslationSchema.safeParse({...value,task_id:"invalid"}).success).toBe(false);
  expect(DocumentTranslationSchema.safeParse({...value,quote:{private:"x"}}).success).toBe(false);
  expect(DocumentTranslationSchema.parse({...value,output:123}).output).toBe("");
});
