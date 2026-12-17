import path from 'node:path';
import {config} from '../config.js';
import type {Store} from '../storage/database.js';
import type {UserSession} from '../types.js';
import {displayName} from './naming.js';

/**
 * user/<user name>/workspace/   the agent's working directory for this user (a duplicate user name becomes name2, name3 ...):
 *                               attachments arrive in input/, and the files the agent creates or changes while a task runs are delivered
 */
const illegal=/[<>:"/\\|?*\x00-\x1f]/g;
const clean=(value:string)=>displayName(value).replace(illegal,'_').replace(/[. ]+$/,'');

export function userDirectory(store:Store,session:Pick<UserSession,'tenant_key'|'user_id'|'display_name'>){
  const name=clean(session.display_name??'')||clean(session.user_id)||'user';
  return path.join(config.user,store.userDirName(session.tenant_key,session.user_id,name));
}
export const workspaceIn=(userDirectory:string)=>path.join(userDirectory,'workspace');
export const userWorkspace=(store:Store,session:Pick<UserSession,'tenant_key'|'user_id'|'display_name'>)=>workspaceIn(userDirectory(store,session));

/** Where the attachments a user sends arrive, inside their workspace. */
export const sessionInputs=(sessionRoot:string)=>path.join(sessionRoot,'input');

/** Compare paths in the same form (both resolved or both real paths). */
export function inside(root:string,file:string){
  const rel=path.relative(root,file);
  return !!rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel);
}

/** A path under a workspace may use the Windows short name or the expanded one. */
export function workspaceFile(workspace:string,root:string,file:string){
  if(inside(root,file))return path.normalize(file);
  if(inside(workspace,file))return path.join(root,path.relative(workspace,file));
}
