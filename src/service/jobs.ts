import {runCommand} from './command.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {config} from '../config.js';
import {log,safeError} from '../log.js';
import {systemPython} from '../agent/environment.js';

/** Loaded from data/shared/<skill>/jobs.json. Jobs run in the skill directory without a user or chat. */
export interface Job {name:string;everyMinutes:number;timeoutMinutes:number;command:string;args:string[];cwd:string}
export interface JobState {name:string;everyMinutes:number;running:boolean;runs:number;lastStart?:number;lastEnd?:number;lastExit?:number|null;lastError?:string}

const NAME=/^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const MAX_MINUTES=7*24*60;
export async function declaredJobs(shared=config.shared,skills=config.skills):Promise<{jobs:Job[];invalid:string[]}>{
  const jobs:Job[]=[],invalid:string[]=[];
  const folders=(await fs.readdir(shared,{withFileTypes:true}).catch(()=>[])).filter(e=>e.isDirectory()).map(e=>e.name).sort();
  for(const skill of folders){
    const file=path.join(shared,skill,'jobs.json'),where=`${skill}/jobs.json`;
    let declared:any;
    try{const text=await fs.readFile(file,'utf8');declared=JSON.parse(text.charCodeAt(0)===0xFEFF?text.slice(1):text);}
    catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')invalid.push(`${where} 无法解析：${(e as Error).message}`);continue;}
    const cwd=path.join(skills,skill);
    if(!await fs.stat(cwd).then(s=>s.isDirectory(),()=>false)){invalid.push(`${where}：skills/ 里没有技能 ${skill}，它的定时任务不运行`);continue;}
    if(!Array.isArray(declared?.jobs)){invalid.push(`${where}：jobs 必须是数组`);continue;}
    for(const [i,job] of declared.jobs.entries()){
      const name=typeof job?.name==='string'?job.name:'',every=job?.everyMinutes,timeout=job?.timeoutMinutes??30;
      const why=!NAME.test(name)?'name 缺失或含有不允许的字符':!Number.isInteger(every)||every<5||every>MAX_MINUTES?`everyMinutes 要是 5 到 ${MAX_MINUTES} 的整数`
        :!Number.isInteger(timeout)||timeout<1||timeout>MAX_MINUTES?`timeoutMinutes 要是 1 到 ${MAX_MINUTES} 的整数`
        :typeof job.command!=='string'||!job.command?'command 缺失':job.args!==undefined&&(!Array.isArray(job.args)||job.args.some((a:unknown)=>typeof a!=='string'))?'args 要是字符串数组'
        :jobs.some(j=>j.name===name)?'与前面的任务同名':'';
      if(why){invalid.push(`${where} 任务 ${name||`#${i+1}`}：${why}`);continue;}
      const command=job.command==='python'?systemPython():job.command==='node'?process.execPath:job.command;
      jobs.push({name,everyMinutes:every,timeoutMinutes:timeout,command,args:job.args??[],cwd});
    }
  }
  return {jobs,invalid};
}

export class Jobs {
  /** The jobs scheduled now, each with its definition (to tell a changed one) and its timer. */
  private scheduled=new Map<string,{definition:string;timer:NodeJS.Timeout}>();
  private states=new Map<string,JobState>();
  private running=new Map<string,Promise<void>>();
  private stopJobs=new AbortController();
  constructor(private firstDelayMs=2*60000){}
  private stateFor(job:Job){
    let state=this.states.get(job.name);
    if(!state){
      state={name:job.name,everyMinutes:job.everyMinutes,running:this.running.has(job.name),runs:0};
      this.states.set(job.name,state);
    }
    return state;
  }
  /** Replace changed schedules without interrupting runs already in progress. */
  update(jobs:Job[]){
    if(this.stopJobs.signal.aborted)return;
    const wanted=new Map(jobs.map(job=>[job.name,job]));
    for(const [name,{definition,timer}] of this.scheduled){
      if(JSON.stringify(wanted.get(name))===definition)continue;
      clearTimeout(timer);this.scheduled.delete(name);
      if(!wanted.has(name)){this.states.delete(name);log.info({job:name},'定时任务已取消');}
    }
    const added:Job[]=[];
    for(const job of jobs){
      if(this.scheduled.has(job.name))continue;
      this.stateFor(job).everyMinutes=job.everyMinutes;
      const entry={definition:JSON.stringify(job),timer:setTimeout(()=>{
        void this.run(job);
        entry.timer=setInterval(()=>{void this.run(job);},job.everyMinutes*60000);entry.timer.unref();
      },this.firstDelayMs)};
      entry.timer.unref();this.scheduled.set(job.name,entry);added.push(job);
    }
    if(added.length)log.info({jobs:added.map(j=>`${j.name}（每 ${j.everyMinutes} 分钟）`)},'定时任务已就绪');
  }
  status():JobState[]{return [...this.states.values()].map(s=>({...s}));}
  /** One run of a job; a run of it still going means this one is skipped. Never rejects. */
  run(job:Job):Promise<void>{
    if(this.stopJobs.signal.aborted)return Promise.resolve();
    const busy=this.running.get(job.name);
    if(busy){log.info({job:job.name},'定时任务上一次还没跑完，这次跳过');return busy;}
    const started=Date.now();
    Object.assign(this.stateFor(job),{running:true,lastStart:started});
    const done=runCommand({...job,timeoutMs:job.timeoutMinutes*60000,stdoutLimit:4000,signal:this.stopJobs.signal}).then(({stdout,stderr,exit,error})=>{
      this.running.delete(job.name);
      const state=this.states.get(job.name);
      if(state)Object.assign(state,{running:false,lastEnd:Date.now(),lastExit:exit,runs:state.runs+1,lastError:error});
      const tail=safeError(new Error((stdout+'\n'+stderr).trim().slice(-2000)));
      const fields={job:job.name,exit,ms:Date.now()-started};
      if(error)log.warn({...fields,error,output:tail},'定时任务失败');
      else log.info({...fields,output:tail.split('\n').at(-1)},'定时任务完成');
    });
    this.running.set(job.name,done);
    return done;
  }
  async stop(){
    this.stopJobs.abort();
    for(const {timer} of this.scheduled.values())clearTimeout(timer);
    this.scheduled.clear();
    await Promise.all(this.running.values());
  }
}
