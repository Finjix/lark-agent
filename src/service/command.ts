import {spawn,type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {skillEnv,type SkillUser} from '../agent/environment.js';
import {safeError} from '../log.js';

interface Command {
  command:string;
  args:string[];
  cwd:string;
  timeoutMs:number;
  stdoutLimit?:number;
  signal?:AbortSignal;
  user?:SkillUser;
}

function endTree(child:ChildProcess){
  if(child.exitCode!==null||child.signalCode!==null||!child.pid)return;
  if(process.platform==='win32')spawn('taskkill',['/pid',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'}).on('error',()=>child.kill());
  else child.kill('SIGKILL');
}

/** Tools, jobs and housekeeping all run in the skill environment. Wait for both pipes to close. */
export async function runCommand({command,args,cwd,timeoutMs,signal,user,stdoutLimit=65536}:Command){
  let stdout='',stderr='',exit:number|null=null,error:string|undefined;
  if(signal?.aborted)return {stdout,stderr,exit,error:'已中断'};
  try{
    const child=spawn(command,args,{cwd,env:skillEnv(user),windowsHide:true,stdio:['ignore','pipe','pipe']});
    child.stdout.setEncoding('utf8').on('data',chunk=>{stdout=(stdout+chunk).slice(-stdoutLimit);});
    child.stderr.setEncoding('utf8').on('data',chunk=>{stderr=(stderr+chunk).slice(-2000);});
    const stop=()=>{
      error=signal?.aborted?'已中断':`超过 ${timeoutMs/60000} 分钟，已结束`;
      endTree(child);
    };
    const timer=setTimeout(stop,timeoutMs);
    signal?.addEventListener('abort',stop,{once:true});
    try{[exit]=await once(child,'close');}
    finally{clearTimeout(timer);signal?.removeEventListener('abort',stop);}
    if(exit!==0)error??=`退出码 ${exit}`;
  }catch(e){error=`启动失败：${safeError(e)}`;}
  return {stdout,stderr,exit,error};
}

export function lastJson(stdout:string):Record<string,unknown>|undefined{
  try{
    const result=JSON.parse(stdout.trimEnd().split('\n').at(-1)!);
    if(result&&typeof result==='object'&&!Array.isArray(result))return result;
  }catch{ /* The caller reports missing output in the tool or job's own terms. */ }
}
