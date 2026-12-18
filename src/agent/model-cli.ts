import {json} from 'node:stream/consumers';
import type {ImageContent,TextContent} from '@earendil-works/pi-ai';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {authFile,config} from '../config.js';

interface Request {system:string;parts:(TextContent|ImageContent)[]}

/** One tool-free completion for a skill's background work. No chat history or user session. */
export async function complete(request:Request,runtime:ModelRuntime){
  const model=runtime.getModel(config.AGENT_PROVIDER,config.AGENT_MODEL);
  if(!model)throw Error('Unknown agent model');
  const reply=await runtime.completeSimple(model,{
    systemPrompt:request.system,
    messages:[{role:'user',content:request.parts,timestamp:Date.now()}],
  },{reasoning:config.AGENT_THINKING==='off'?undefined:config.AGENT_THINKING,maxTokens:16384});
  if(reply.stopReason!=='stop')throw Error('Incomplete model response');
  return reply.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('\n');
}

if(import.meta.main){
  try{
    const request=await json(process.stdin) as Request;
    const runtime=await ModelRuntime.create({authPath:authFile(),modelsPath:null,refreshOnCreate:false});
    try{process.stdout.write(await complete(request,runtime));}
    finally{await runtime.settleCredentialWrites();}
  }catch{
    // Provider errors can contain credentials or group content.
    process.exitCode=1;
  }
}
