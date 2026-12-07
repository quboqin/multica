// @vitest-environment node
import { expect, it } from "vitest";
import { translationSelection } from "./translation";
import { DocumentTranslationSchema } from "./schema";

it("resolves exact saved selection with context and refuses ambiguous or changed quotes", () => {
  expect(translationSelection("你好 world", "", { quote: "你好", prefix: "", suffix: " world" })).toEqual({block_id:"",quote:"你好",start:0,end:2});
  expect(translationSelection("same same", "", { quote:"same",prefix:"",suffix:"" })).toBeNull();
  expect(translationSelection("other", "", { quote:"same",prefix:"",suffix:"" })).toBeNull();
});
it("fails malformed translation identities and handles unknown status without inventing success", () => {
  const value={task_id:crypto.randomUUID(),status:"future",quote:"a",target_language:"zh"};
  expect(DocumentTranslationSchema.parse(value)).toMatchObject({status:"unknown",output:""});
  expect(DocumentTranslationSchema.safeParse({...value,task_id:"invalid"}).success).toBe(false);
  expect(DocumentTranslationSchema.safeParse({...value,quote:{private:"x"}}).success).toBe(false);
  expect(DocumentTranslationSchema.parse({...value,output:123}).output).toBe("");
});
