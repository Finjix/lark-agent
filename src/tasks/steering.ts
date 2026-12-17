import {SteerRefused,type Steer} from '../agent/runner.js';
import type {AgentInput} from '../agent/input.js';
import type {Turn} from '../agent/turn.js';

/**
 * How the user's further messages reach one task's turn. The turn offers a way in once it takes input and withdraws it when it can no longer
 * take any; the task closes it for good when it is over. Hand-overs wait until there is a way in and go one after another, so messages reach
 * the turn in the order they were sent.
 */
export class Steering {
  /** The turn's steps, which show what the user added. */
  turn?:Turn;
  private steer?:Steer;
  private wake!:()=>void;
  private tail=new Promise<void>(resolve=>{this.wake=resolve;});

  // One turn has one opportunity to accept messages. Closing also wakes messages
  // whose target was cancelled before it could start.
  offer(steer:Steer|undefined){this.steer=steer;this.wake();}
  close(){this.offer(undefined);}

  join(input:()=>Promise<AgentInput>){
    const run=this.tail.then(async()=>{
      const steer=this.steer;
      if(!steer)throw new SteerRefused();
      const message=await input();
      // A download can outlast the turn.
      if(this.steer!==steer)throw new SteerRefused();
      await steer(message);
    });
    this.tail=run.catch(()=>{});
    return run;
  }
}
