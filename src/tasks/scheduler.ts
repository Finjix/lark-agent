import {config} from '../config.js';
import {TaskService} from './service.js';
import type {Task} from '../types.js';
import {log,safeError} from '../log.js';
/** How often the queue is looked at for tasks that can start. */
const TICK_MS=3000;
export function canSchedule(task:Task,active:Task[]){
  // Each user's messages share one conversation and must retain their order.
  if(active.some(t=>t.tenant_key===task.tenant_key&&t.user_id===task.user_id))return false;
  if(task.thread_id&&active.some(t=>t.thread_id===task.thread_id))return false;
  const locks=new Set(active.flatMap(t=>JSON.parse(t.resources) as string[]));
  return !(JSON.parse(task.resources) as string[]).some(r=>locks.has(r));
}
export class Scheduler {
  private timer?:NodeJS.Timeout; private starts=new Set<Promise<void>>();
  private stopped=false;
  constructor(private service:TaskService){}
  /** Queued tasks are looked at every TICK_MS (and once at the start). */
  start(){this.timer=setInterval(()=>this.tick(),TICK_MS);this.tick();}
  tick(){
    if(this.stopped)return;
    // A database hiccup must cost one round, not the whole process: this runs inside a timer callback.
    try{this.schedule();}catch(e){log.error({error:safeError(e)},'调度轮询失败，下一轮重试');}
  }
  private schedule(){
    const active=this.service.store.active();
    // Availability controls new starts only. A running turn can time out while the agent is down.
    if(config.TASK_TIMEOUT_MS>0)for(const task of active){
      if(!task.cancel_requested&&task.started_at&&Date.now()-task.started_at>config.TASK_TIMEOUT_MS){
        this.service.store.update(task.id,{cancel_requested:1});
        this.service.interrupt(task);
      }
    }
    if(!this.service.agent.ready)return;
    const blocked=new Set<string>();
    active.push(...this.service.held());
    for(const task of this.service.store.waiting()){
      const user=`${task.tenant_key}:${task.user_id}`;
      if(blocked.has(user))continue;
      // A message still being handed to a task came before the user's later ones: if the task ends without taking it, it runs first.
      if(task.status==='STEERING'||!canSchedule(task,active)||this.service.paused(task)){blocked.add(user);continue;}
      this.service.store.transition(task.id,'STARTING',{started_at:Date.now()});
      const current=this.service.store.get(task.id)!;
      active.push(current);
      const start=this.service.start(current).catch(e=>log.error({taskId:task.id,error:safeError(e)},'调度异常'));
      this.starts.add(start);void start.finally(()=>this.starts.delete(start));
    }
  }
  async stop(){
    this.stopped=true;
    clearInterval(this.timer);
    this.service.stop();
    await Promise.all(this.starts);
  }
}
