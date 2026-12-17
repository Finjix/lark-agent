import {Database} from './sqlite.js';
import {randomUUID} from 'node:crypto';
import {terminal,BOT_DOWN,TERMINAL_SQL,WAITING_SQL, type Task, type TaskStatus, type IncomingAttachment,type TaskInput,type UserSession} from '../types.js';
import {displayName} from '../users/naming.js';

/**
 * The version of the schema this program creates. 2 added the task states STEERING and STEERED to the tables of 1; 3 dropped the table of the
 * images Codex generated (the agent has no image tool: images it makes are files in the workspace). A database of version 1 or 2 is taken over
 * (the old table is dropped); from then on an older program refuses it, instead of misreading it. A database of any other version is not touched.
 * `thread_id` (of tasks and user_sessions) is the id of the agent's chat: a pi session now, a Codex thread before (such a chat is not found any
 * more, and the user's next message starts a new one).
 */
const VERSION=3,TAKEN_OVER=[1,2];
export type OutboxRow={id:string;payload:string;attempts:number;version:number}&(
  {kind:'NOTICE';task_id:string|null}|{kind:'VIEW'|'FILE';task_id:string}
);
export class Store {
  db: Database; private columns?:Set<string>;
  constructor(file:string){
    this.db = new Database(file);
    this.db.pragma('busy_timeout = 5000');
    // Judged before anything is written to the file: a database this program cannot use is left exactly as it was.
    const version = this.db.pragma('user_version',{simple:true}) as number;
    if(version!==0&&version!==VERSION&&!TAKEN_OVER.includes(version)){this.db.close();throw Error(`数据库 ${file} 的版本（user_version=${version}）与程序（${VERSION}）不一致，不能使用`);}
    try{
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('foreign_keys = ON');
      if(version!==VERSION)this.migrate();
    }catch(e){this.db.close();throw e;}
  }
  private migrate(){
    this.db.transaction(()=>{
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, tenant_key TEXT NOT NULL, user_id TEXT NOT NULL, chat_id TEXT NOT NULL,
          source_message_id TEXT NOT NULL, instruction TEXT NOT NULL, thread_id TEXT, workspace_path TEXT, status TEXT NOT NULL,
          result TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', progress TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
          cancel_requested INTEGER NOT NULL DEFAULT 0, resources TEXT NOT NULL DEFAULT '[]', cleaned_at INTEGER,
          session_id TEXT REFERENCES user_sessions(id), steps TEXT NOT NULL DEFAULT '[]',
          UNIQUE(tenant_key,source_message_id));
        CREATE INDEX IF NOT EXISTS task_queue ON tasks(status,created_at);
        CREATE INDEX IF NOT EXISTS task_user ON tasks(tenant_key,user_id,created_at);
        CREATE TABLE IF NOT EXISTS task_messages (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id), message_id TEXT, card_id TEXT,
          sequence INTEGER NOT NULL DEFAULT 0, finalized INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS delivery_outbox (
          id TEXT PRIMARY KEY, task_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, error TEXT NOT NULL DEFAULT '');
        CREATE INDEX IF NOT EXISTS outbox_due ON delivery_outbox(status,next_attempt_at);
        CREATE TABLE IF NOT EXISTS task_events (id INTEGER PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),
          kind TEXT NOT NULL, payload TEXT NOT NULL,created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS task_event_lookup ON task_events(task_id,kind,id);
        CREATE TABLE IF NOT EXISTS task_artifacts (id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),
          path TEXT NOT NULL,name TEXT NOT NULL,size INTEGER NOT NULL,file_key TEXT,message_id TEXT,kind TEXT NOT NULL DEFAULT 'file',UNIQUE(task_id,path));
        DROP TABLE IF EXISTS task_generated_images;
        CREATE TABLE IF NOT EXISTS task_inputs (task_id TEXT NOT NULL REFERENCES tasks(id),ordinal INTEGER NOT NULL,
          kind TEXT NOT NULL, key TEXT NOT NULL,name TEXT NOT NULL,path TEXT,size INTEGER,PRIMARY KEY(task_id,ordinal));
        CREATE TABLE IF NOT EXISTS user_sessions (id TEXT PRIMARY KEY,tenant_key TEXT NOT NULL,user_id TEXT NOT NULL,
          thread_id TEXT UNIQUE,workspace_path TEXT,created_at INTEGER NOT NULL,display_name TEXT,retired_at INTEGER);
        CREATE UNIQUE INDEX IF NOT EXISTS current_user_session ON user_sessions(tenant_key,user_id) WHERE retired_at IS NULL;
        CREATE TABLE IF NOT EXISTS user_dirs (tenant_key TEXT NOT NULL,user_id TEXT NOT NULL,name TEXT NOT NULL UNIQUE COLLATE NOCASE,created_at INTEGER NOT NULL,PRIMARY KEY(tenant_key,user_id));
      `);
      this.db.exec(`PRAGMA user_version = ${VERSION}`);
    })();
  }
  get(id:string):Task|undefined {return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Task|undefined;}
  session(id:string):UserSession|undefined{return this.db.prepare('SELECT * FROM user_sessions WHERE id=?').get(id) as UserSession|undefined;}
  /** The user's directory name under user/: allocated once and never changed; another user with the same name gets 2, 3, ... appended. */
  userDirName(tenant:string,user:string,wanted:string):string{
    return this.db.transaction(()=>{
      const existing=this.db.prepare('SELECT name FROM user_dirs WHERE tenant_key=? AND user_id=?').get(tenant,user) as {name:string}|undefined;
      if(existing)return existing.name;
      for(let n=1;;n++){
        const name=n===1?wanted:`${wanted}${n}`;
        const taken=this.db.prepare('SELECT 1 FROM user_dirs WHERE name=?').get(name);
        if(!taken){this.db.prepare('INSERT INTO user_dirs(tenant_key,user_id,name,created_at) VALUES(?,?,?,?)').run(tenant,user,name,Date.now());return name;}
      }
    })();
  }
  /** Every user directory handed out under user/. */
  userDirs():{tenant_key:string;user_id:string;name:string}[]{return this.db.prepare('SELECT tenant_key,user_id,name FROM user_dirs ORDER BY created_at').all() as any;}
  sessions():UserSession[]{return this.db.prepare('SELECT * FROM user_sessions WHERE retired_at IS NULL ORDER BY created_at,rowid').all() as unknown as UserSession[];}
  nameSession(id:string,name:string){
    const session=this.session(id);if(!session)throw Error('用户会话不存在');
    const normalized=displayName(name);if(!normalized)return session;
    this.db.prepare('UPDATE user_sessions SET display_name=? WHERE id=?').run(normalized,id);
    return this.session(id)!;
  }
  /** The name a user's current chat has (from Feishu, when it was last looked up), without opening a chat for them. */
  knownName(tenant:string,user:string):string|undefined{
    const row=this.db.prepare('SELECT display_name FROM user_sessions WHERE tenant_key=? AND user_id=? AND retired_at IS NULL').get(tenant,user) as {display_name:string|null}|undefined;
    return row?.display_name??undefined;
  }
  sessionFor(task:Task):UserSession{
    return this.db.transaction(()=>{
      let session=this.db.prepare('SELECT * FROM user_sessions WHERE tenant_key=? AND user_id=? AND retired_at IS NULL').get(task.tenant_key,task.user_id) as UserSession|undefined;
      if(!session){this.db.prepare('INSERT INTO user_sessions(id,tenant_key,user_id,created_at) VALUES(?,?,?,?)').run(task.id,task.tenant_key,task.user_id,Date.now());session=this.session(task.id)!;}
      this.update(task.id,{session_id:session.id});return session;
    })();
  }
  /** Retires a user's chat and opens an empty one in its place; the next input starts a new chat of the agent. */
  private replaceSession(previous:UserSession):UserSession{
    const id=randomUUID(),now=Date.now();
    this.db.prepare('UPDATE user_sessions SET retired_at=? WHERE id=?').run(now,previous.id);
    this.db.prepare('INSERT INTO user_sessions(id,tenant_key,user_id,created_at,display_name) VALUES(?,?,?,?,?)').run(id,previous.tenant_key,previous.user_id,now,previous.display_name);
    return this.session(id)!;
  }
  /** The chat this task was going to continue no longer exists in the agent's home; the task goes on in a new one. */
  renewSession(task:Task,reason:'missing'):UserSession{
    return this.db.transaction(()=>{
      const previous=this.sessionFor(task),next=this.replaceSession(previous);
      this.update(task.id,{session_id:next.id,thread_id:null});
      this.event(task.id,'SESSION_REPLACED',{reason,previousSessionId:previous.id,previousThreadId:previous.thread_id,sessionId:next.id});
      return next;
    })();
  }
  /** /new: forgets the conversation. False when the user has no chat yet, so there is nothing to forget. */
  resetSession(tenant:string,user:string):boolean{
    return this.db.transaction(()=>{
      const current=this.db.prepare('SELECT * FROM user_sessions WHERE tenant_key=? AND user_id=? AND retired_at IS NULL').get(tenant,user) as UserSession|undefined;
      if(!current?.thread_id)return false;this.replaceSession(current);return true;
    })();
  }
  /** The folder the agent works in for this user. */
  setSessionWorkspace(id:string,directory:string){this.db.prepare('UPDATE user_sessions SET workspace_path=? WHERE id=?').run(directory,id);}
  bindSession(id:string,threadId:string){
    const session=this.session(id);if(!session)throw Error('用户会话不存在');
    if(session.thread_id&&session.thread_id!==threadId)throw Error('用户会话已经绑定其他对话');
    this.db.prepare('UPDATE user_sessions SET thread_id=? WHERE id=?').run(threadId,id);
  }
  list(status?:TaskStatus):Task[]{return (status?this.db.prepare('SELECT * FROM tasks WHERE status=? ORDER BY created_at,rowid').all(status):this.db.prepare('SELECT * FROM tasks ORDER BY created_at,rowid').all()) as unknown as Task[];}
  /** Messages that have not started (queued, or being handed to the running task), in the order they came. */
  waiting():Task[]{return this.db.prepare(`SELECT * FROM tasks WHERE status IN ${WAITING_SQL} ORDER BY created_at,rowid`).all() as unknown as Task[];}
  /** Match the queue index directly. Messages waiting to join a turn do not hold a lock. */
  active():Task[]{return this.db.prepare("SELECT * FROM tasks WHERE status IN ('STARTING','RUNNING') ORDER BY created_at,rowid").all() as unknown as Task[];}
  /** True while the user has a task that has not finished (queued, being handed to the running one, starting or running). */
  busy(tenant:string,user:string):boolean {return !!this.db.prepare(`SELECT 1 FROM tasks WHERE tenant_key=? AND user_id=? AND status NOT IN ${TERMINAL_SQL} LIMIT 1`).get(tenant,user);}
  /** The user's tasks that have not ended, queued or running. */
  unfinished(tenant:string,user:string):Task[]{return this.db.prepare(`SELECT * FROM tasks WHERE tenant_key=? AND user_id=? AND status NOT IN ${TERMINAL_SQL} ORDER BY created_at,rowid`).all(tenant,user) as unknown as Task[];}
  taskForMessage(tenant:string,messageId:string):Task|undefined{return this.db.prepare('SELECT * FROM tasks WHERE tenant_key=? AND source_message_id=?').get(tenant,messageId) as Task|undefined;}
  create(input:Pick<Task,'tenant_key'|'user_id'|'chat_id'|'source_message_id'|'instruction'>,resources:string[]=[],attachments:IncomingAttachment[]=[]){
    return this.db.transaction(()=>{
      const existing=this.taskForMessage(input.tenant_key,input.source_message_id);
      if(existing)return {task:existing,created:false};
      const id=randomUUID();
      this.db.prepare(`INSERT INTO tasks(id,tenant_key,user_id,chat_id,source_message_id,instruction,status,created_at,resources)
        VALUES(?,?,?,?,?,?,'QUEUED',?,?)`).run(id,input.tenant_key,input.user_id,input.chat_id,input.source_message_id,input.instruction,Date.now(),JSON.stringify(resources));
      this.db.prepare('INSERT INTO task_messages(task_id) VALUES(?)').run(id);
      for(const [ordinal,a] of attachments.entries())this.db.prepare('INSERT INTO task_inputs(task_id,ordinal,kind,key,name) VALUES(?,?,?,?,?)').run(id,ordinal,a.kind,a.key,a.name);
      this.event(id,'QUEUED',{}); this.enqueue(`view:${id}`,id,'VIEW',{});
      return {task:this.get(id)!,created:true};
    })();
  }
  inputs(taskId:string):TaskInput[]{return this.db.prepare('SELECT ordinal,kind,key,name,path,size FROM task_inputs WHERE task_id=? ORDER BY ordinal').all(taskId) as unknown as TaskInput[];}
  inputReady(taskId:string,ordinal:number,path:string,size:number){this.db.prepare('UPDATE task_inputs SET path=?,size=? WHERE task_id=? AND ordinal=?').run(path,size,taskId,ordinal);}
  /** Moves a task from one state to another only if it is still in the first: false when something else got to it first. No card is updated. */
  claim(id:string,from:TaskStatus,to:TaskStatus):boolean{
    const changed=Number(this.db.prepare('UPDATE tasks SET status=? WHERE id=? AND status=?').run(to,id,from).changes)>0;
    if(changed)this.event(id,to,{from});return changed;
  }
  update(id:string,patch:Partial<Task>){
    const columns=this.columns??=new Set(this.db.prepare('PRAGMA table_info(tasks)').all().map((r:any)=>r.name as string));
    const entries=Object.entries(patch).filter(([k,v])=>columns.has(k)&&k!=='id'&&v!==undefined);
    if(entries.length)this.db.prepare(`UPDATE tasks SET ${entries.map(([k])=>`${k}=?`).join(',')} WHERE id=?`).run(...entries.map(([,v])=>v),id);
  }
  transition(id:string,status:TaskStatus,patch:Partial<Task>={}){
    this.db.transaction(()=>{
      const old=this.get(id); if(!old||terminal(old.status))return;
      this.update(id,{...patch,status,...terminal(status)?{finished_at:Date.now()}: {}});
      this.event(id,status,{}); this.enqueue(`view:${id}`,id,'VIEW',{});
    })();
  }
  event(id:string,kind:string,payload:unknown){this.db.prepare('INSERT INTO task_events(task_id,kind,payload,created_at) VALUES(?,?,?,?)').run(id,kind,JSON.stringify(payload),Date.now());}
  hasDelivery(id:string){return !!this.db.prepare('SELECT 1 FROM delivery_outbox WHERE id=?').get(id);}
  /** Only cards change. Recollecting a file or notice must not reset its delivery or retry delay. */
  enqueue(id:string,taskId:string|null,kind:OutboxRow['kind'],payload:unknown){
    this.db.prepare(`INSERT INTO delivery_outbox(id,task_id,kind,payload,next_attempt_at) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,status='PENDING',
      next_attempt_at=CASE WHEN status='PENDING' THEN next_attempt_at ELSE excluded.next_attempt_at END,
      version=version+1,error='' WHERE excluded.kind='VIEW'`).run(id,taskId,kind,JSON.stringify(payload),Date.now());
  }
  /** A timer refresh joins the back of the queue. It never overrides a failure or a pending update. */
  refreshCard(taskId:string){
    this.db.prepare("UPDATE delivery_outbox SET status='PENDING',next_attempt_at=?,version=version+1 WHERE id=? AND status='DELIVERED'").run(Date.now(),`view:${taskId}`);
  }
  /** Rows ready to send; `files` limits them to uploads (true) or everything else (false). */
  due(files?:boolean):OutboxRow[]{
    return this.db.prepare(`SELECT * FROM delivery_outbox WHERE status IN ('PENDING','RETRYING') AND next_attempt_at<=?
      ${files===undefined?'':` AND (kind='FILE')=${files?1:0}`} ORDER BY next_attempt_at,rowid LIMIT 20`).all(Date.now()) as OutboxRow[];
  }
  ack(id:string,version:number){this.db.prepare("UPDATE delivery_outbox SET status='DELIVERED',attempts=0,error='' WHERE id=? AND version=?").run(id,version);}
  retry({id,version,attempts}:OutboxRow,error:string,permanent=false){
    this.db.prepare(`UPDATE delivery_outbox SET attempts=attempts+1,status=?,error=?,next_attempt_at=? WHERE id=? AND version=?`).run(
      permanent?'FAILED':'RETRYING',error,Date.now()+1000*2**Math.min(8,attempts)+Math.random()*500,id,version);
  }
  /**
   * Called once when the service starts. Whatever the previous run left behind is dead: the agent ran inside that process, so a task that was
   * running is over (its card is finished once, instead of staying at "running" for ever), and a message that never started (or was being handed
   * to a running one) is cancelled.
   * Undelivered notices and replies of finished tasks are dropped, so starting the service never speaks to users about the past.
   * Dropped rows stay as FAILED, so `retry-delivery` can still resend one on purpose.
   */
  discardLeftovers(){
    return this.db.transaction(()=>{
      const cancelled=this.db.prepare(`UPDATE tasks SET status='CANCELLED',finished_at=?,error='' WHERE status IN ${WAITING_SQL}`).run(Date.now()).changes;
      const dropped=this.db.prepare(`UPDATE delivery_outbox SET status='FAILED',error='服务重启，已丢弃重启前未送达的消息'
        WHERE status IN ('PENDING','RETRYING') AND (kind='NOTICE' OR task_id IN (SELECT id FROM tasks WHERE status IN ${TERMINAL_SQL}))`).run().changes;
      // After the drop on purpose: the card update of an interrupted task is the one delivery that must still go out.
      const running=this.active();
      for(const task of running)this.transition(task.id,'FAILED',{error:BOT_DOWN});
      return {cancelled:Number(cancelled),dropped:Number(dropped),interrupted:running.length};
    })();
  }
  /** Files are eligible for cleanup only once all their deliveries have succeeded. */
  expired(before:number){
    return this.db.prepare(`SELECT id,tenant_key,user_id,session_id,workspace_path FROM tasks
      WHERE cleaned_at IS NULL AND finished_at<? AND status IN ${TERMINAL_SQL}
      AND id NOT IN (SELECT task_id FROM delivery_outbox WHERE task_id IS NOT NULL AND status!='DELIVERED')
      ORDER BY finished_at`).all(before) as Pick<Task,'id'|'tenant_key'|'user_id'|'session_id'|'workspace_path'>[];
  }
  /**
   * Forgets what is long over: finished tasks that ended before `before` (with their events, messages, files, inputs and deliveries) unless
   * one of their deliveries is still to go out, retired chats retired before it that no task refers to any more, and all but the newest
   * `notices` sent notices (their ids only keep a notice from going out twice for the same message, which Feishu redelivers within hours).
   * Unfinished tasks, current chats and user directories stay. The file is shrunk when much of it is free.
   */
  forget(before:number,notices=500):{tasks:number;sessions:number;notices:number}{
    const forgotten=this.db.transaction(()=>{
      this.db.exec('CREATE TEMP TABLE IF NOT EXISTS forgotten(id TEXT PRIMARY KEY)');this.db.exec('DELETE FROM temp.forgotten');
      this.db.prepare(`INSERT INTO temp.forgotten SELECT id FROM tasks WHERE finished_at IS NOT NULL AND finished_at<? AND status IN ${TERMINAL_SQL}
        AND NOT EXISTS (SELECT 1 FROM delivery_outbox o WHERE o.task_id=tasks.id AND o.status IN ('PENDING','RETRYING'))`).run(before);
      for(const table of ['task_events','task_artifacts','task_inputs','task_messages','delivery_outbox'])
        this.db.exec(`DELETE FROM ${table} WHERE task_id IN (SELECT id FROM temp.forgotten)`);
      const tasks=Number(this.db.prepare('DELETE FROM tasks WHERE id IN (SELECT id FROM temp.forgotten)').run().changes);
      this.db.exec('DELETE FROM temp.forgotten');
      const sessions=Number(this.db.prepare('DELETE FROM user_sessions WHERE retired_at IS NOT NULL AND retired_at<? AND NOT EXISTS (SELECT 1 FROM tasks WHERE session_id=user_sessions.id)').run(before).changes);
      const sent=Number(this.db.prepare(`DELETE FROM delivery_outbox WHERE task_id IS NULL AND status NOT IN ('PENDING','RETRYING')
        AND rowid NOT IN (SELECT rowid FROM delivery_outbox WHERE task_id IS NULL ORDER BY rowid DESC LIMIT ?)`).run(notices).changes);
      return {tasks,sessions,notices:sent};
    })();
    if(forgotten.tasks+forgotten.sessions+forgotten.notices){
      const pages=this.db.pragma('page_count',{simple:true}) as number,free=this.db.pragma('freelist_count',{simple:true}) as number;
      // Not now (another statement is still reading, say) is not a failure: the free pages are used again, and the next round tries again.
      try{if(pages>256&&free*4>pages)this.db.exec('VACUUM');this.db.pragma('wal_checkpoint(TRUNCATE)');}catch{}
    }
    return forgotten;
  }
  messages(taskId:string):any{return this.db.prepare('SELECT * FROM task_messages WHERE task_id=?').get(taskId);}
  nextSequence(taskId:string){return this.db.prepare('UPDATE task_messages SET sequence=sequence+1 WHERE task_id=? RETURNING sequence').get(taskId) as {sequence:number};}
  stats(){return {tasks:this.db.prepare('SELECT status,count(*) AS count FROM tasks GROUP BY status').all(),deliveries:this.db.prepare('SELECT status,count(*) AS count FROM delivery_outbox GROUP BY status').all()};}
  close(){this.db.close();}
}
