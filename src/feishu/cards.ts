import {terminal,BOT_DOWN,type Task,type Step} from '../types.js';
export const labels:Record<string,string>={QUEUED:'排队中',STEERING:'正在补充给执行中的任务',STARTING:'正在启动',RUNNING:'执行中',COMPLETED:'已完成',FAILED:'执行失败',
  CANCELLED:'已取消',INTERRUPTED:'已中断',STEERED:'已补充给执行中的任务'};
export function limitText(text:string,bytes=18000){
  if(Buffer.byteLength(text,'utf8')<=bytes)return text;
  let result='',size=0;for(const c of text){const n=Buffer.byteLength(c);if(size+n>bytes-80)break;result+=c;size+=n;}return result+'\n\n（内容较长，完整结果以附件为准）';
}
export const working=(task:Task)=>task.status==='STARTING'||task.status==='RUNNING';
export function elapsedSeconds(task:Task,now=Date.now()){return Math.max(0,Math.floor((now-(task.started_at??task.created_at))/1000));}
/** Feishu rejects the whole card if a markdown image is anything but one of its own image keys (the agent may write data: URIs, local paths and web addresses); image files are sent as separate messages. */
export const withoutImages=(text:string)=>text.replace(/!\[([^\]]*)\]\((<[^>\n]*>|[^)\n]*)\)/g,(_all,alt:string,url:string)=>{
  // A web address stays as a plain link (Feishu cannot show it as an image but the user can open it); data: URIs and local paths are dropped.
  const target=url.replace(/^<|>$/g,'').trim();return /^https?:\/\//i.test(target)?`[${alt||target}](${target})`:'';
}).replace(/\n{3,}/g,'\n\n').trim();
/** What follows the text of a task: why it failed, and how it ended. */
function tailParts(task:Task){
  const parts:string[]=[];
  if(task.error)parts.push(limitText(task.error,1500));
  // The bot-down sentence stands alone: no status label after it.
  if(['FAILED','CANCELLED','INTERRUPTED'].includes(task.status)&&task.error!==BOT_DOWN)parts.push(labels[task.status]);
  return parts;
}
/** The whole reply as text: used for the preview in the chat list and to tell an empty card from one with something to show. */
export function renderTask(task:Task){
  // A message handed to the task that was running is answered on that task's card (where it shows as a step): it has no card of its own.
  if(task.status==='STEERING'||task.status==='STEERED')return '';
  const parts=[limitText(withoutImages(task.progress),7000),limitText(withoutImages(task.result),12000),...tailParts(task)].filter(Boolean);
  if(!parts.length&&task.status==='COMPLETED')parts.push('本轮已完成。');
  return limitText(parts.join('\n\n'),24000);
}
export function messageSummary(content:string){return [...content.replace(/\s+/g,' ').trim()].slice(0,80).join('');}

// ---- the card body: the agent's steps in order
const LONG_MESSAGE=600,CARD_BYTES=26000;
const oneLine=(text:string,max:number)=>{const line=text.replace(/\s+/g,' ').trim();return line.length>max?`${line.slice(0,max)}…`:line;};
const markdown=(content:string)=>({tag:'markdown',content});
/** A folded block that opens on a tap: long notes sit in these, so the answer is what the eye lands on. */
const panel=(title:string,body:string)=>({tag:'collapsible_panel',expanded:false,header:{title:{tag:'plain_text',content:title}},elements:[markdown(body||' ')]});
function parseSteps(task:Task):Step[]{try{const steps=JSON.parse(task.steps??'[]');return Array.isArray(steps)?steps:[];}catch{return [];}}
function stepElement(step:Step,last:boolean){
  switch(step.type){
    case 'message':{
      const text=limitText(withoutImages(step.text),12000);if(!text)return;
      return last||text.length<=LONG_MESSAGE?markdown(text):panel(`💬 ${oneLine(text,40)}`,text);
    }
    // Commands, file changes and tool calls are not shown on the card: the user wants the answer, not the plumbing (what is made for them
    // arrives as files). They stay in the stored steps.
    case 'command':case 'files':case 'tool':return;
    // What the user added while the task ran, where the agent took it in.
    case 'user':return markdown(`➕ 补充：${oneLine(withoutImages(step.text)||'（附件）',300)}${step.files.length?`\n📎 ${step.files.map(f=>oneLine(f,60)).join('、')}`:''}`);
  }
}
/** A card holds about 30 KB. When a long task has more than that, the oldest panels give up their contents first, then the oldest steps are left out. */
function fit(elements:NonNullable<ReturnType<typeof stepElement>>[]){
  // Count each element and its separator once. Rendering runs on every timer tick.
  const size=(element:unknown)=>Buffer.byteLength(JSON.stringify(element))+1;
  const sizes=elements.map(size);
  let bytes=sizes.reduce((sum,n)=>sum+n,1);
  for(const [index,element] of elements.entries()){
    if(bytes<=CARD_BYTES)return elements;
    if(!('elements' in element))continue;
    element.elements=[markdown('（内容已省略）')];
    const reduced=size(element);
    bytes-=sizes[index]-reduced;
    sizes[index]=reduced;
  }
  let omitted=0;
  while(bytes>CARD_BYTES&&omitted<elements.length-1)bytes-=sizes[omitted++];
  return omitted?[markdown(`（前面 ${omitted} 步已省略）`),...elements.slice(omitted)]:elements;
}
export function cardElements(task:Task,content:string){
  const steps=parseSteps(task),lastMessage=steps.findLastIndex(s=>s.type==='message');
  const elements=steps.flatMap((step,i)=>{const element=stepElement(step,i===lastMessage);return element?[element]:[];});
  if(!elements.length)return [{tag:'markdown',element_id:'task_content',content:content||' '}];
  const tail=tailParts(task);if(tail.length)elements.push(markdown(tail.join('\n\n')));
  return fit(elements);
}
export function cardJson(task:Task,content:string,streaming=!terminal(task.status),now=Date.now()){
  const title=`小薯思考中 - ${elapsedSeconds(task,now)}s`;
  return {schema:'2.0',config:{update_multi:true,streaming_mode:streaming,summary:{content:working(task)?title:messageSummary(content)}},
    ...(working(task)?{header:{title:{tag:'plain_text',content:title},template:'green'}}:{}),
    body:{elements:cardElements(task,content)}};
}
