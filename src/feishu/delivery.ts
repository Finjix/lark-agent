import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {inside,sessionInputs,workspaceFile} from '../users/layout.js';
import {Store,type OutboxRow} from '../storage/database.js';
import {config} from '../config.js';
import {terminal,type Task} from '../types.js';
import {FeishuClient,FeishuError} from './client.js';
import {cardJson,renderTask,messageSummary,working,elapsedSeconds} from './cards.js';
import {safeError,log} from '../log.js';

/** Runs calls one at a time, at most `cap` starts per sliding `interval` ms. */
export class RateGate {
  private tail:Promise<unknown>=Promise.resolve(); private starts:number[]=[];
  constructor(private cap:number,private interval:number){}
  add<T>(fn:()=>Promise<T>):Promise<T>{
    const run=this.tail.then(async()=>{
      for(;;){
        const now=Date.now();this.starts=this.starts.filter(t=>now-t<this.interval);
        if(this.starts.length<this.cap)break;
        await new Promise(r=>setTimeout(r,this.starts[0]+this.interval-now));
      }
      this.starts.push(Date.now());return fn();
    });
    this.tail=run.catch(()=>{});return run;
  }
}
export async function ownedArtifact(workspace:string,candidate:string){
  const root=await fs.realpath(workspace),file=await fs.realpath(candidate);
  if(!deliverable(root,file))throw Error('交付文件不属于当前任务目录');
  const stat=await fs.stat(file);if(!stat.isFile())throw Error('交付项不是文件');
  if(stat.size>30*1024*1024)throw Error('文件超过当前机器人 30 MB 上传上限');
  return {path:file,name:path.basename(file),size:stat.size};
}
const MAX_UNLINKED=10,OVERFLOW=/^lark-result-.+\.md$/;
function deliverable(root:string,file:string){
  return inside(root,file)&&!inside(sessionInputs(root),file);
}
/** New or changed workspace files. Explicit links do not count toward the automatic limit. */
export async function outputFiles(root:string,window?:{from:number;to:number},linked?:ReadonlyMap<string,string>){
  const found:string[]=[];
  const walk=async(directory:string,depth:number):Promise<void>=>{
    let entries;try{entries=await fs.readdir(directory,{withFileTypes:true});}catch{return;}
    for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
      if(found.length>=MAX_UNLINKED)return;
      // Hidden files, and the long replies this service itself wrote as files (another task's, written once that task had ended).
      if(entry.name.startsWith('.')||OVERFLOW.test(entry.name))continue;
      const full=path.join(directory,entry.name);
      if(entry.isFile()){
        if(linked?.has(full))continue;
        // A file that went away since the listing (a temporary file of something still running) or cannot be read is not a deliverable; it must not hold back the reply.
        if(window){const stat=await fs.stat(full).catch(()=>undefined);if(!stat)continue;const at=Math.floor(Math.max(stat.mtimeMs,stat.birthtimeMs));if(at<window.from||at>window.to)continue;}
        found.push(full);
      }else if(entry.isDirectory()&&depth<3&&path.relative(sessionInputs(root),full)!=='')await walk(full,depth+1);
    }
  };
  await walk(root,0);return found;
}
/** Local file targets of the markdown links in a reply. Parentheses inside a path ("report (2).pdf") are balanced, not taken for the end of the link. */
export function artifactLinks(text:string){
  const links:string[]=[];
  for(const open of text.matchAll(/\]\(/g)){
    const start=open.index!+2;let target:string;
    if(text[start]==='<'){const end=text.indexOf('>',start);if(end<0||text[end+1]!==')')continue;target=text.slice(start+1,end);}
    else{let depth=0,end=start;for(;end<text.length&&text[end]!=='\n';end++){if(text[end]==='(')depth++;else if(text[end]===')'&&!depth--)break;}if(text[end]!==')')continue;target=text.slice(start,end);}
    if(target.includes('\n')||!/^(?:[A-Za-z]:[\\/]|\/)/.test(target))continue;
    try{links.push(decodeURIComponent(target).replace(/:\d+$/,''));}catch{links.push(target);}
  }
  return links;
}
export class Delivery {
  private timer?:NodeJS.Timeout;
  private cards?:Promise<void>;
  private uploads?:Promise<void>;
  private stopping=false;
  private renderedSeconds=new Map<string,number>();
  private gate=new RateGate(5,1000);
  // Uploads wait on their own gate and loop: a large file on a slow link must not hold up everyone's streaming cards.
  private fileGate=new RateGate(2,1000);
  constructor(private store:Store,private feishu:FeishuClient){}
  start(){this.timer=setInterval(()=>{void this.tick();},config.CARD_UPDATE_INTERVAL_MS);void this.tick();}
  async tick(){
    // Replies go out over REST, so a reconnecting long connection must not hold them back; only wait until the client has started.
    if(this.stopping||this.feishu.started===false)return;
    const started:Promise<void>[]=[];
    if(!this.uploads)started.push(this.uploads=this.pump(true).finally(()=>{this.uploads=undefined;}));
    if(!this.cards)started.push(this.cards=this.pump(false).finally(()=>{this.cards=undefined;}));
    await Promise.all(started);
  }
  private async pump(files:boolean){
    try{
      if(!files)for(const task of this.store.active()){
        if(this.renderedSeconds.get(task.id)!==elapsedSeconds(task))this.store.refreshCard(task.id);
      }
      for(const row of this.store.due(files))await this.deliverRow(row);
    }catch(e){log.error({files,error:safeError(e)},'投递轮询失败，下一轮重试');}
  }
  private async deliverRow(row:OutboxRow){
    try{await this.deliver(row);this.store.ack(row.id,row.version);}
    // ENOENT is permanent for uploads only. A card update can still be retried.
    catch(e){const error=safeError(e);const permanent=(e instanceof FeishuError&&[99991672,99991663,99991664,230006,230002].includes(e.code))||(row.kind==='FILE'&&(e as NodeJS.ErrnoException)?.code==='ENOENT');
      this.store.retry(row,error,permanent);log.warn({deliveryId:row.id,code:e instanceof FeishuError?e.code:undefined},'消息投递等待重试或配置修复');}
  }
  private async deliver(row:OutboxRow){
    const payload=JSON.parse(row.payload);
    if(row.kind==='NOTICE'){
      await this.gate.add(()=>this.feishu.reply(payload.message,payload.chat,'text',{text:payload.text},this.uuid(row.id)));return;
    }
    const task=this.store.get(row.task_id);if(!task)throw Error('投递任务不存在');
    if(row.kind==='FILE'){
      const artifact=this.store.db.prepare('SELECT * FROM task_artifacts WHERE id=?').get(payload.artifactId) as any;
      if(!artifact||artifact.message_id)return;
      const image=artifact.kind==='image';
      if(!artifact.file_key){
        artifact.file_key=await this.fileGate.add(async()=>{
          const file=await ownedArtifact(task.workspace_path!,artifact.path);
          return image?(await this.feishu.uploadImage(file.path)).image_key:(await this.feishu.upload(file.path,artifact.name)).file_key;
        });
        if(!artifact.file_key)throw Error('飞书未返回附件上传标识');
        this.store.db.prepare('UPDATE task_artifacts SET file_key=? WHERE id=?').run(artifact.file_key,artifact.id);
      }
      const sent=await this.fileGate.add(()=>this.feishu.reply(task.source_message_id,task.chat_id,image?'image':'file',image?{image_key:artifact.file_key}:{file_key:artifact.file_key},this.uuid(row.id)));
      this.store.db.prepare('UPDATE task_artifacts SET message_id=? WHERE id=?').run(sent.message_id,artifact.id);return;
    }
    if(row.kind!=='VIEW')throw Error('未知投递类型');
    // A queued or steered message shares the workspace but produced no files of its own.
    if(terminal(task.status)&&task.started_at)await this.collectArtifacts(task);
    await this.updateCard(task);
  }
  private uuid(id:string){return createHash('sha256').update(id).digest('hex').slice(0,32);}
  private async updateCard(task:Task){
    const now=Date.now(),message=this.store.messages(task.id);
    const content=renderTask(task)||(working(task)?' ':'');
    if(!content)return;
    // After nine minutes switch to whole-card updates. A task already done at first delivery never opens a stream.
    const streaming=!message.finalized&&working(task)&&now-(task.started_at??task.created_at)<9*60*1000;
    const card={type:'card_json',data:JSON.stringify(cardJson(task,content,streaming,now))};
    let cardId=message.card_id;
    if(!cardId){
      const created=await this.gate.add(()=>this.feishu.raw('POST','/open-apis/cardkit/v1/cards',card));
      if(!created.card_id)throw Error('飞书未返回 card_id');
      cardId=created.card_id;
      this.store.db.prepare('UPDATE task_messages SET card_id=?,finalized=? WHERE task_id=?').run(cardId,streaming?0:1,task.id);
    }else{
      const url=`/open-apis/cardkit/v1/cards/${cardId}`;
      if(!streaming&&!message.finalized){
        const {sequence}=this.store.nextSequence(task.id);
        const settings=JSON.stringify({config:{streaming_mode:false,summary:{content:messageSummary(content)}}});
        try{await this.gate.add(()=>this.feishu.raw('PATCH',`${url}/settings`,{settings,sequence,uuid:`s_${task.id}_${sequence}`}));}
        catch(e){if(!(e instanceof FeishuError&&/stream|流式/i.test(e.message)))throw e;}
        this.store.db.prepare('UPDATE task_messages SET finalized=1 WHERE task_id=?').run(task.id);
      }
      const {sequence}=this.store.nextSequence(task.id);
      await this.gate.add(()=>this.feishu.raw('PUT',url,{card,sequence,uuid:`u_${task.id}_${sequence}`}));
    }
    if(!message.message_id){
      const sent=await this.gate.add(()=>this.feishu.reply(task.source_message_id,task.chat_id,'interactive',{type:'card',data:{card_id:cardId}},this.uuid(`card:${task.id}`)));
      this.store.db.prepare('UPDATE task_messages SET message_id=? WHERE task_id=?').run(sent.message_id,task.id);
    }
    if(working(task))this.renderedSeconds.set(task.id,elapsedSeconds(task,now));else this.renderedSeconds.delete(task.id);
  }
  private async collectArtifacts(task:Task){
    // A file that cannot be staged or validated must never hold back the final reply: tell the user and carry on.
    const reject=(name:string,e:unknown,key=name)=>{
      const id=`artifact-rejected:${task.id}:${this.uuid(key)}`,reason=safeError(e);
      if(this.store.hasDelivery(id))return;
      this.store.event(task.id,'ARTIFACT_REJECTED',{name,reason});
      this.store.enqueue(id,task.id,'NOTICE',{chat:task.chat_id,message:task.source_message_id,text:`任务 ${task.id} 的附件未发送：${name}
${reason}`});
    };
    if(!task.workspace_path)return;
    const image=(file:string)=>/\.(png|jpe?g|gif|webp)$/i.test(file)?'image':'file';
    const root=await fs.realpath(task.workspace_path).catch(()=>task.workspace_path!);
    const paths=new Map<string,string>();
    for(const link of artifactLinks(task.result)){
      const file=workspaceFile(task.workspace_path,root,link);
      if(file&&deliverable(root,file))paths.set(file,'file');
    }
    if(Buffer.byteLength(task.result)>12000){
      const file=path.join(root,`lark-result-${task.id}.md`);
      try{
        await fs.mkdir(task.workspace_path,{recursive:true});
        try{await fs.writeFile(file,task.result,{flag:'wx'});}catch(e:any){if(e.code!=='EEXIST')throw e;}
        paths.set(file,'file');
      }catch(e){reject(path.basename(file),e);}
    }
    const window={from:task.started_at??task.created_at,to:task.finished_at??Date.now()};
    for(const file of await outputFiles(root,window,paths))paths.set(file,image(file));
    for(const [candidate,requestedKind] of paths){
      try{
        const file=await ownedArtifact(task.workspace_path,candidate),id=this.uuid(`${task.id}:${file.path}`);
        // Feishu's image upload limit is 10 MB; larger images remain downloadable files.
        const kind=requestedKind==='image'&&file.size<=10*1024*1024?'image':'file';
        this.store.db.transaction(()=>{this.store.db.prepare('INSERT OR IGNORE INTO task_artifacts(id,task_id,path,name,size,kind) VALUES(?,?,?,?,?,?)').run(id,task.id,file.path,file.name,file.size,kind);
          this.store.enqueue(`file:${id}`,task.id,'FILE',{artifactId:id});})();
      }catch(e){reject(path.basename(candidate),e,candidate);}
    }
  }
  /** Finish in-flight work before the last pass. Cards can enqueue new files. */
  async stop(){
    this.stopping=true;
    clearInterval(this.timer);
    await Promise.all([this.cards,this.uploads]);
    if(this.timer&&this.feishu.started){
      await this.pump(false);
      await this.pump(true);
    }
  }
}
