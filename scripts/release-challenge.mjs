#!/usr/bin/env node
// Tag Actions has read-only GitHub credentials and artifact runtime upload only.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { github, listRuns } from "./mac-validation/checks.mjs";
import { branch, digest, hex, id, repoId, requireValid, time, utc } from "./mac-validation/policy.mjs";
import { challenge, checkRun, fourDigest, pages, readFour, requireReceipt, workflowPath } from "./mac-validation/release-bridge.mjs";
import { objects } from "./mac-validation/objects.mjs";

export async function waitReceipt(client, expected, now=Date.now, pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)), begin=undefined) {
  const deadline=now()+30000;
  while(now()<deadline){
    try{return requireReceipt(await listRuns(client,expected.head),expected,now(),begin);}
    catch(error){if(!(error instanceof Error) || error.message!=="RELEASE_RECEIPT_MISSING")throw error;}
    await pause(1000);
  }
  throw new Error("RELEASE_RECEIPT_TIMEOUT");
}

/** @param {string} mode @param {any} [env] */
export async function tagChallenge(mode, env=process.env) {
  requireValid(["begin","read","complete"].includes(mode) && env.GITHUB_REPOSITORY==="quboqin/multica" &&
    env.GITHUB_EVENT_NAME==="push" && env.GITHUB_REF?.startsWith("refs/tags/") && hex(env.MAC_RELEASE_DEPLOYMENT) &&
    id(Number(env.GITHUB_RUN_ID)) && id(Number(env.GITHUB_RUN_ATTEMPT)) && env.RUNNER_TEMP && env.GITHUB_OUTPUT,"RELEASE_ENV");
  const head=execFileSync("git",["--no-replace-objects","rev-parse","HEAD"],{encoding:"utf8"}).trim();
  requireValid(head===env.GITHUB_SHA,"RELEASE_SHA");
  const pin={head,tag:env.GITHUB_REF.slice(10),until:utc(Date.now()+300000),workflow_digest:digest(readFileSync(workflowPath))};
  const client=github(env.GH_TOKEN??"");
  const runId=Number(env.GITHUB_RUN_ID),attempt=Number(env.GITHUB_RUN_ATTEMPT);
  const run=await client.get(`/actions/runs/${runId}`);
  await checkRun(client,pin,runId,attempt,time(run.created_at),Date.now());
  const path=join(env.RUNNER_TEMP,`multica-release-${runId}-${attempt}.json`);
  const persist=(state,first=false)=>writeFileSync(path,JSON.stringify(state),{mode:0o600,flag:first?"wx":"w"});
  const prepare=(phase,four="0".repeat(64))=>{
    const c=challenge(attempt,phase,four);
    const artifactPath=join(env.RUNNER_TEMP,c.nonce+".txt");
    writeFileSync(artifactPath,"release authority challenge\n",{mode:0o600,flag:"wx"});
    appendFileSync(env.GITHUB_OUTPUT,`artifact_name=${c.name}\nartifact_path=${artifactPath}\n`);
    return c;
  };
  if(mode==="begin") {
    const c=prepare("begin");
    persist({pin,runId,attempt,deployment:env.MAC_RELEASE_DEPLOYMENT,challenge:c},true);
    return {prepared:true};
  }
  const state=JSON.parse(readFileSync(path,"utf8"));
  requireValid(state.pin.head===head && state.pin.tag===pin.tag && state.pin.workflow_digest===pin.workflow_digest &&
    state.runId===runId && state.attempt===attempt && state.deployment===env.MAC_RELEASE_DEPLOYMENT &&
    !state.consumed && time(state.pin.until)>Date.now() && state.challenge.phase===(mode==="read"?"begin":"complete"),"RELEASE_STATE");
  const artifacts=await pages(client,`/actions/runs/${runId}/artifacts`,"artifacts");
  const matches=artifacts.filter(a=>a.name===state.challenge.name);
  requireValid(matches.length===1 && matches[0].expired===false,"RELEASE_ARTIFACT");
  const expected={deployment:state.deployment,repo_id:repoId,ref:branch,head,tag:pin.tag,workflow_digest:pin.workflow_digest,
    run_id:runId,attempt,phase:state.challenge.phase,nonce:state.challenge.nonce,artifact_id:matches[0].id};
  const proof=await waitReceipt(client,expected,Date.now,undefined,state.begin);
  if(mode==="read"){
    const bundle=await readFour(client,client,objects(process.cwd()),head);
    requireValid(proof.four_digest===fourDigest(bundle) && time(proof.expires_at)>Date.now(),"RELEASE_CHANGED");
    state.begin=proof;state.four_digest=fourDigest(bundle);state.challenge=prepare("complete",state.four_digest);persist(state);
    return {read:true};
  }
  requireValid(proof.four_digest===state.four_digest && state.challenge.four_digest===state.four_digest && time(proof.expires_at)>Date.now(),"RELEASE_CHANGED");
  // State files alone never authorize: both records were just read from the
  // actual App's Checks API for these fresh, run-scoped artifact challenges.
  state.consumed=true;persist(state);
  console.log(JSON.stringify({head,tag:pin.tag,run_id:runId,attempt,receipt_digest:digest(proof)}));
  return {verified:true};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  tagChallenge(process.argv[2]).catch(error=>{console.error(error.message);process.exitCode=1;});
}
