import * as lark from '@larksuiteoapi/node-sdk';
import {createReadStream,createWriteStream} from 'node:fs';
import {addAbortSignal} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {config} from '../config.js';
import {log,safeError} from '../log.js';
import {InputRejected,type IncomingMessage,type IncomingAttachment} from '../types.js';
import {incomingMessage} from './incoming.js';

/** Images come whole, and Feishu serves them up to 100 MB. */
export const MAX_IMAGE_BYTES=100*1024*1024;
/** Feishu takes at most 32 MB per Range request. */
const PIECE_BYTES=30*1024*1024,PIECE_TIMEOUT_MS=180000;
const tooLarge=()=>new InputRejected('附件超过 100 MB 接收上限，请拆分后分别发送');

export class FeishuError extends Error {constructor(message:string,public code:number){super(message);}}
export function checked(response:any){
  if(response?.code&&response.code!==0)throw new FeishuError(String(response.msg??'飞书请求失败'),response.code);
  return response?.data??response;
}
export function sanitizedFeishuError(error:any){
  if(error instanceof FeishuError)return error;
  const data=error?.response?.data,fields=(data?.error?.field_violations??[]).map((x:any)=>`${x.field}: ${x.description}`).join('; ');
  return new FeishuError(safeError(new Error([data?.msg??error?.message??'飞书请求失败',fields].filter(Boolean).join(' — '))),typeof data?.code==='number'?data.code:0);
}
export async function downloadError(error:any){
  const body=error?.response?.data;
  let parsed=body;
  if(typeof body?.[Symbol.asyncIterator]==='function'){
    const chunks:Buffer[]=[];let size=0;
    const timer=setTimeout(()=>body.destroy?.(),3000);timer.unref();
    try{
      for await(const chunk of body){size+=chunk.length;if(size>65536){body.destroy?.();break;}chunks.push(Buffer.from(chunk));}
      parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }catch{parsed=undefined;}finally{clearTimeout(timer);}
  }
  const result=sanitizedFeishuError({message:error?.message,response:{data:parsed}});
  if(result.code===99991672&&/im:message/.test(result.message))return new FeishuError('下载用户附件需要应用身份权限 im:message:readonly，请在飞书开发者后台开通并发布新版本；如需审批，须完成审批。',result.code);
  return result;
}
/** A connection attempt that has not opened by then is given up and retried; a ping not answered by then ends the connection, which is then rebuilt. */
export const WS_HANDSHAKE_TIMEOUT_MS=20000,WS_PONG_TIMEOUT_S=30;
/** The text of a long-connection log call of the SDK (it passes its arguments as one array, tagged "[ws]" or "ws"), links removed; undefined for any other. */
export function connectionDetail(args:any[]){
  const parts=(Array.isArray(args[0])?args[0]:args).filter((x:unknown)=>typeof x==='string') as string[];
  if(!/^\[?ws\]?$/.test(parts[0]??''))return undefined;
  return {detail:parts.slice(1).join(' ').replace(/\b(?:wss?|https?):\/\/\S+/gi,'[URL]').slice(0,300)};
}
export class FeishuClient {
  sdk:lark.Client; ws?:lark.WSClient; started=false; botId='';lastError='';
  private appId:string; private appSecret:string;
  private userNames=new Map<string,{name:string|undefined;expires:number}>();
  private userNameRequests=new Map<string,Promise<string|undefined>>();
  // The SDK's own logs can carry request details, so only the long connection's are kept, as text without links (its URL holds a ticket); the rest are discarded.
  private logger={
    error:(...args:any[])=>{this.lastError='飞书 SDK 连接或请求异常';log.warn(connectionDetail(args)??{},'飞书 SDK 报告连接或请求异常（详情已脱敏）');},
    warn:(...args:any[])=>{const detail=connectionDetail(args);if(detail)log.warn(detail,'飞书长连接告警');},
    info:(...args:any[])=>{const detail=connectionDetail(args);if(detail)log.info(detail,'飞书长连接');},
    debug:(..._args:any[])=>{},trace:(..._args:any[])=>{},
  };
  /** Live state of the long connection: idle, connecting, connected, reconnecting or failed. */
  get state(){return this.ws?.getConnectionStatus().state??'idle';}
  /** Attempts of the current reconnect loop; 0 while connected. */
  get reconnectAttempts(){return this.ws?.getConnectionStatus().reconnectAttempts??0;}
  get connected(){return this.state==='connected';}
  constructor(credentials={appId:config.FEISHU_APP_ID,appSecret:config.FEISHU_APP_SECRET}){
    this.appId=credentials.appId;this.appSecret=credentials.appSecret;lark.defaultHttpInstance.defaults.timeout=30000;
    this.sdk=new lark.Client({appId:this.appId,appSecret:this.appSecret,appType:lark.AppType.SelfBuild,domain:lark.Domain.Feishu,logger:this.logger});
  }
  private async protect<T>(fn:()=>Promise<T>){try{return checked(await fn());}catch(e){throw sanitizedFeishuError(e);}}
  async raw(method:string,url:string,data?:any){return this.protect(()=>this.sdk.request({method,url:`https://open.feishu.cn${url}`,data}));}
  async getUserName(userId:string):Promise<string|undefined>{
    const cached=this.userNames.get(userId);if(cached&&cached.expires>Date.now())return cached.name;
    const pending=this.userNameRequests.get(userId);if(pending)return pending;
    const request=(async()=>{
      let name:string|undefined;
      try{
        const response=await this.protect(()=>this.sdk.request({method:'GET',
          url:`https://open.feishu.cn/open-apis/contact/v3/users/${encodeURIComponent(userId)}?user_id_type=open_id`,timeout:5000}));
        if(typeof response.user?.name==='string'&&response.user.name.trim())name=response.user.name.trim();
        else log.warn('用户信息未返回姓名；自动命名需要 contact:user.base:readonly 权限和对应的用户可见范围');
      }catch(e){
        log.warn({code:e instanceof FeishuError?e.code:undefined},'暂未获取用户显示名；会话保留现有名称，请检查 contact:contact.base:readonly、contact:user.base:readonly 权限和用户可见范围');
      }
      this.userNames.set(userId,{name,expires:Date.now()+(name?6*60*60*1000:60000)});return name;
    })();
    this.userNameRequests.set(userId,request);
    try{return await request;}finally{this.userNameRequests.delete(userId);}
  }
  async start(receive:(message:IncomingMessage)=>Promise<void>){
    if(!this.appId||!this.appSecret)throw Error('请先在项目 .env 中配置飞书 App ID 和 App Secret');
    const info=await this.raw('GET','/open-apis/bot/v3/info');this.botId=info.bot?.open_id??info.open_id??'';
    const recovered=()=>{this.lastError='';};
    // Without these the SDK waits forever on a handshake that never answers, and keeps a connection that no longer carries anything
    // (no pong to its pings) for "connected": the bot then stays deaf while reporting itself healthy.
    this.ws=new lark.WSClient({appId:this.appId,appSecret:this.appSecret,domain:lark.Domain.Feishu,logger:this.logger,
      handshakeTimeoutMs:WS_HANDSHAKE_TIMEOUT_MS,wsConfig:{pingTimeout:WS_PONG_TIMEOUT_S},
      onReady:recovered,onReconnected:recovered,onError:error=>{this.lastError=safeError(error);}});
    await this.ws.start({eventDispatcher:new lark.EventDispatcher({logger:this.logger}).register({'im.message.receive_v1':async(event:any)=>{
      const message=incomingMessage(event,this.botId);if(!message)return;
      // Let persistence errors reject: SDK may retry, while the unique message key prevents duplicates.
      await receive(message);
    }})});
    this.started=true;
  }
  async reply(messageId:string,chatId:string,type:string,content:unknown,uuid:string){
    if(messageId)return this.protect(()=>this.sdk.im.message.reply({path:{message_id:messageId},data:{msg_type:type,content:JSON.stringify(content),uuid,reply_in_thread:false}}));
    return this.protect(()=>this.sdk.im.message.create({params:{receive_id_type:'chat_id'},data:{receive_id:chatId,msg_type:type,content:JSON.stringify(content),uuid}}));
  }
  async upload(file:string,name:string){return this.protect(()=>this.sdk.im.file.create({data:{file_type:'stream',file_name:name,file:createReadStream(file)}}));}
  async uploadImage(file:string){return this.protect(()=>this.sdk.im.image.create({data:{image_type:'message',image:createReadStream(file)}}));}
  /** A single pipeline owns the output and handles write errors and backpressure across all pieces. */
  async downloadResource(messageId:string,attachment:IncomingAttachment,destination:string,signal?:AbortSignal){
    const request={path:{message_id:messageId,file_key:attachment.key},params:{type:attachment.kind}};
    const resource=this.sdk.im.messageResource;
    const image=attachment.kind==='image';
    let size=0,contentType='';
    async function* pieces(){
      let total:number|undefined;
      do{
        signal?.throwIfAborted();
        let response;
        try{
          response=await resource.get(request,image?undefined:{headers:{Range:`bytes=${size}-${size+PIECE_BYTES-1}`}});
        }catch(e){
          const error=await downloadError(e);
          // Feishu can reject the very first range of an empty file. Don't retry permission or network errors.
          if(image||size||(![40009,234046].includes(error.code)&&(e as any)?.response?.status!==416))throw error;
          response=await resource.get(request).catch(async cause=>{throw await downloadError(cause);});
        }
        const {headers}=response,stream=response.getReadableStream();
        contentType||=String(headers['content-type']??'');
        const range=headers['content-range'];
        let expected:number|undefined;
        try{
          if(image&&Number(headers['content-length'])>MAX_IMAGE_BYTES)throw tooLarge();
          if(!image&&(range!==undefined||size)){
            const match=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(range));
            if(!match||Number(match[1])!==size)throw Error('附件分段下载的位置不符');
            expected=Number(match[2])+1;
            total??=Number(match[3]);
            if(expected<=size||expected>total||total!==Number(match[3]))throw Error('附件分段下载的大小不符');
          }
          addAbortSignal(AbortSignal.timeout(PIECE_TIMEOUT_MS),stream);
          if(signal)addAbortSignal(signal,stream);
          for await(const chunk of stream){
            size+=chunk.length;
            if(image&&size>MAX_IMAGE_BYTES)throw tooLarge();
            yield chunk;
          }
          if(expected!==undefined&&size!==expected)throw Error('附件分段下载不完整');
        }finally{stream.destroy();}
      }while(total!==undefined&&size<total);
    }
    await pipeline(pieces(),createWriteStream(destination,{flags:'wx'}),{signal});
    return {size,contentType};
  }
  close(){this.started=false;this.ws?.close({force:true});this.ws=undefined;}
}
