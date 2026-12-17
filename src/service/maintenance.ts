import fs from 'node:fs/promises';
import path from 'node:path';
import type {Stats} from 'node:fs';
import {loadSkillsFromDir,parseFrontmatter} from '@earendil-works/pi-coding-agent';
import {config} from '../config.js';
import {systemPython,type SkillUser} from '../agent/environment.js';
import {Store} from '../storage/database.js';
import {log,safeError} from '../log.js';
import {removeInputs} from '../feishu/inputs.js';
import {inside,workspaceIn,workspaceFile} from '../users/layout.js';
import {runCommand,lastJson} from './command.js';

const DAY=86400000;
/** A file's age is its most recent creation, change or move (as in sweep): one a later task changed or delivered again is still in use. */
const untouched=(stat:Stats,cutoff:number)=>Math.max(stat.birthtimeMs,stat.mtimeMs,stat.ctimeMs)<cutoff;
function missing(error:NodeJS.ErrnoException){if(error.code!=='ENOENT')throw error;}
/** Only remove registered files that still belong to this workspace and have been untouched for the retention period. */
export async function cleanup(store:Store,now=Date.now()){
  const cutoff=now-config.RETENTION_DAYS*DAY;
  for(const task of store.expired(cutoff)){
    if(store.busy(task.tenant_key,task.user_id))continue;
    // Nothing of its own to remove (it never ran in a workspace and received nothing): done with, so it is not looked at again every day.
    const inputs=store.inputs(task.id);
    if(!task.workspace_path&&!inputs.length){store.update(task.id,{cleaned_at:now});continue;}
    try{
      const session=task.session_id?store.session(task.session_id):undefined;
      const root=task.workspace_path&&await fs.realpath(task.workspace_path).catch(missing);
      if(root){
        if(!session?.workspace_path||root!==await fs.realpath(session.workspace_path)||!await plainDirectory(task.workspace_path!))
          throw Error('目录不满足会话任务所有权检查，跳过清理');
        for(const {path:file} of store.db.prepare('SELECT path FROM task_artifacts WHERE task_id=?').all(task.id) as {path:string}[]){
          const expected=workspaceFile(task.workspace_path!,root,file);
          if(!expected||await fs.realpath(file).catch(missing)!==expected)continue;
          if(untouched(await fs.lstat(file),cutoff))await fs.rm(file,{force:true});
        }
        const received:string[]=[];
        for(const {path:file} of inputs){
          const stat=file&&await fs.lstat(file).catch(missing);
          if(file&&stat&&untouched(stat,cutoff))received.push(file);
        }
        if(received.length)await removeInputs(received,root);
      }
      store.update(task.id,{cleaned_at:now});store.event(task.id,'CLEANED',{});
    }catch(e){log.warn({taskId:task.id,error:safeError(e)},'保留策略清理已跳过');}
  }
}

/** What a sweep took away. */
export interface Removed {files:number;bytes:number}
const nothing=():Removed=>({files:0,bytes:0});
const addTo=(total:Removed,more:Removed)=>{total.files+=more.files;total.bytes+=more.bytes;};
/** A real folder. A link (symlink, junction) is not one: lstat does not follow it, so nothing outside the swept folder is reached through it. */
const plainDirectory=async(directory:string)=>(await fs.lstat(directory).catch(()=>undefined))?.isDirectory()===true;
/** Sweep old files without following links. Keep the root and any directory still in use. */
async function sweep(root:string,cutoff:number,signal?:AbortSignal,only?:RegExp,shallow=false):Promise<Removed>{
  const removed=nothing();
  if(!await plainDirectory(root))return removed;
  const walk=async(directory:string)=>{
    for(const entry of await fs.readdir(directory,{withFileTypes:true})){
      if(signal?.aborted)return;
      const target=path.join(directory,entry.name);
      try{
        if(entry.isDirectory()){
          if(shallow)continue;
          await walk(target);
          // rmdir refuses a folder that still holds something, which is the answer.
          if((await fs.lstat(target)).birthtimeMs<cutoff)await fs.rmdir(target).catch(()=>{});
        }else if(!only||only.test(entry.name)){
          const stat=await fs.lstat(target);
          if(!untouched(stat,cutoff))continue;
          await fs.rm(target,{force:true});removed.files++;removed.bytes+=stat.isFile()?stat.size:0;
        }
      }catch(e){log.debug({path:target,error:safeError(e)},'清理时跳过一项');}
    }
  };
  try{await walk(root);}catch(e){log.debug({path:root,error:safeError(e)},'清理时无法读取目录');}
  return removed;
}

/** Only chats and crash reports expire in pi's home. Credentials stay. */
const AGENT_EXPENDABLE:{folder:string;only?:RegExp}[]=[{folder:'sessions',only:/\.jsonl$/i},{folder:'.',only:/^crashes\.json$/}];
/** `start.cmd backup` makes data/backup-<time>.sqlite: the newest few stay whatever their age, older ones go once untouched as long as anything. */
const BACKUPS_KEPT=3;
async function oldBackups(data:string,cutoff:number):Promise<Removed>{
  const removed=nothing(),stamp=(name:string)=>Number(name.slice('backup-'.length,-'.sqlite'.length));
  const backups=(await fs.readdir(data).catch(()=>[] as string[])).filter(name=>/^backup-\d+\.sqlite$/.test(name)).sort((a,b)=>stamp(b)-stamp(a));
  for(const name of backups.slice(BACKUPS_KEPT)){
    const file=path.join(data,name),stat=await fs.lstat(file).catch(()=>undefined);
    if(!stat?.isFile()||!untouched(stat,cutoff))continue;
    try{await fs.rm(file);removed.files++;removed.bytes+=stat.size;}catch(e){log.debug({path:file,error:safeError(e)},'清理时跳过一项');}
  }
  return removed;
}

export function pruneOf(skillMd:string):string|undefined{
  const {frontmatter}=parseFrontmatter<{metadata?:{prune?:unknown}}>(skillMd);
  const value=frontmatter.metadata?.prune;
  return typeof value==='string'?value.trim()||undefined:undefined;
}
/** A skill can declare a Python cleanup command in SKILL.md under metadata.prune. */
export interface SkillPrune {skill:string;dir:string;script:string;args:string[]}
export async function skillPrunes(skills=config.skills):Promise<SkillPrune[]>{
  const found:SkillPrune[]=[];
  for(const skill of loadSkillsFromDir({dir:skills,source:'project'}).skills){
    const declared=pruneOf(await fs.readFile(skill.filePath,'utf8').catch(()=>''));
    if(!declared)continue;
    const [script='',...args]=declared.split(/\s+/).filter(Boolean);
    const file=path.resolve(skill.baseDir,script);
    if(!/\.py$/i.test(script)||!inside(skill.baseDir,file)){log.warn({skill:skill.name,prune:declared},'技能的 prune 不是技能目录里的 Python 脚本，不运行');continue;}
    found.push({skill:skill.name,dir:skill.baseDir,script:file,args});
  }
  return found;
}
/** The agent's Feishu module cleans up after itself the same way (`feishu.py prune`), in the user directories that hold its `feishu/`. */
export async function feishuPrune(entry=config.feishu):Promise<SkillPrune[]>{
  return await fs.stat(entry).then(s=>s.isFile(),()=>false)?[{skill:'feishu',dir:path.dirname(entry),script:entry,args:['prune']}]:[];
}
const PRUNE_TIMEOUT_MS=30*60_000;
async function runPrune(prune:SkillPrune,user:SkillUser,signal?:AbortSignal):Promise<Removed>{
  const {stdout,stderr,exit,error}=await runCommand({command:systemPython(),args:[prune.script,...prune.args],
    cwd:prune.dir,user,signal,timeoutMs:PRUNE_TIMEOUT_MS});
  const answer=lastJson(stdout);
  if(!error&&answer?.status==='ok')return {files:Number(answer.files)||0,bytes:Number(answer.bytes)||0};
  if(!signal?.aborted)log.warn({skill:prune.skill,directory:user.dir,exit,error,answer,stderr:stderr.slice(-500)},'技能的过期数据清理失败');
  return nothing();
}

export interface Purged {logs:Removed;backups:Removed;workspaces:Removed;scratch:Removed;skills:Record<string,Removed>;agent:Removed}
type Roots=Pick<typeof config,'data'|'user'|'agentHome'|'skills'>&{feishu?:string};
const usable=(name:string)=>!!name&&name!=='.'&&name!=='..'&&path.basename(name)===name;
/** Sweep idle user directories and run each installed skill's own cleanup for its data. */
export async function purge(store:Store,options:{now?:number;roots?:Roots;signal?:AbortSignal;prunes?:SkillPrune[]}={}):Promise<Purged>{
  const {now=Date.now(),roots=config,signal}=options,cutoff=now-config.RETENTION_DAYS*DAY;
  const prunes=options.prunes??[...(roots.feishu?await feishuPrune(roots.feishu):[]),...await skillPrunes(roots.skills)];
  const purged:Purged={logs:nothing(),backups:nothing(),workspaces:nothing(),scratch:nothing(),skills:{},agent:nothing()};
  addTo(purged.logs,await sweep(path.join(roots.data,'logs'),cutoff,signal,/\.jsonl$/));
  addTo(purged.backups,await oldBackups(roots.data,cutoff));
  for(const {tenant_key,user_id,name} of store.userDirs()){
    if(signal?.aborted)return purged;
    if(!usable(name)||store.busy(tenant_key,user_id))continue;
    const directory=path.join(roots.user,name);
    if(!await plainDirectory(directory))continue;
    addTo(purged.workspaces,await sweep(workspaceIn(directory),cutoff,signal));
    addTo(purged.scratch,await sweep(path.join(directory,'tmp'),cutoff,signal));
    for(const prune of prunes){
      if(signal?.aborted)return purged;
      // Re-checked each time: a prune can take long, and a task the user starts meanwhile may be using the skill's data.
      if(store.busy(tenant_key,user_id)||!await plainDirectory(path.join(directory,prune.skill)))continue;
      addTo(purged.skills[prune.skill]??=nothing(),await runPrune(prune,{dir:directory,openId:user_id},signal));
    }
  }
  if(!store.active().length)for(const {folder,only} of AGENT_EXPENDABLE)addTo(purged.agent,await sweep(path.join(roots.agentHome,folder),cutoff,signal,only,folder==='.'));
  return purged;
}

let running:Promise<void>|undefined;
/** One round of housekeeping, run at start and then every 72 hours. It never rejects, and a round that is still running is not started a second time. */
export function housekeeping(store:Store,signal?:AbortSignal):Promise<void>{
  return running??=(async()=>{
    try{await cleanup(store);}catch(e){log.warn({error:safeError(e)},'保留策略清理失败');}
    try{
      const purged=await purge(store,{signal});
      const {skills,...own}=purged;
      if([...Object.values(own),...Object.values(skills)].some(x=>x.files))log.info(purged,'已清理超过保留期的数据');
    }catch(e){log.warn({error:safeError(e)},'过期数据清理失败');}
    // Task records are kept twice as long as files: by then cleanup and purge are long done with them.
    try{
      const forgotten=store.forget(Date.now()-2*config.RETENTION_DAYS*DAY);
      if(forgotten.tasks+forgotten.sessions+forgotten.notices)log.info(forgotten,'已清理过期的任务记录');
    }catch(e){log.warn({error:safeError(e)},'任务记录清理失败');}
  })().finally(()=>{running=undefined;});
}
